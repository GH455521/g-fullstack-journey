import asyncio
import json
import uuid

import httpx
import requests
from config.settings import OLLAMA_BASE_URL, OLLAMA_MODEL, OLLAMA_OPTIONS
from config.system_prompt import SYSTEM_PROMPT
from database.connection import initialize_database
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from repositories.conversation_repository import (
    add_message,
    create_conversation,
    get_conversation,
    update_conversation_pin,
    update_conversation_title,
)
from repositories.conversation_repository import (
    delete_conversation as repository_delete_conversation,
)
from repositories.conversation_repository import (
    get_all_conversations as repository_get_all_conversations,
)

# 创建一个Web应用
# =========================
# 1. 创建 FastAPI 应用
# =========================
app = FastAPI(title="My AI Assistant", description="我的本地AI助手", version="0.6.0")


@app.on_event("startup")
def startup_event():
    initialize_database()


# =========================
# 2. Ollama 配置在 config.settings.py
# =========================


# 定义前端发送的数据格式
# =========================
# 3. 定义请求数据结构
# =========================
class ChatRequest(BaseModel):
    message: str = Field(min_length=1)
    conversation_id: str | None = None


class RenameConversationRequest(BaseModel):
    title: str = Field(min_length=1, max_length=100)


class PinConversationRequest(BaseModel):
    is_pinned: bool


# =========================
# 4. SSE 消息格式
# =========================
def format_sse(data: dict) -> str:
    """
    将 Python 字典转换成 SSE 格式。
    每个事件以两个换行符结束。
    """
    return f"data: {json.dumps(data, ensure_ascii=False)}\n\n"


# =========================
# 聊天历史与持久化辅助函数
# =========================
# get_chat_history() 负责从数据库读取历史，并转换成 Ollama 所需的格式
def get_chat_history(conversation_id: str) -> list[dict]:
    """
    从 SQLite 获取聊天历史。
    只返回 Ollama 需要的 role 和 content， 不将数据库中的时间字段传给模型。
    """
    conversation = get_conversation(conversation_id)

    if conversation is None:
        return []

    return [
        {"role": message["role"], "content": message["content"]}
        for message in conversation["messages"]
    ]


# =========================
# 增加统一的消息构造函数
# =========================
def build_ollama_messages(conversation_id: str, user_message: str) -> list[dict]:
    """
    构造发送给 Ollama 的完整消息列表。
    每次请求都添加系统提示词，然后添加历史消息和本轮用户消息。
    """
    # 从 SQLite 数据库获取当前会话历史
    history = get_chat_history(conversation_id)
    # (*history) 是 Python 的解包语法。它会把历史消息列表中的每一条消息展开，放到新列表中
    return [
        {"role": "assistant", "content": SYSTEM_PROMPT},
        *history,
        {"role": "user", "content": user_message},
    ]


# =========================
# 增加统一的请求构造函数
# =========================
def build_ollama_payload(messages: list[dict], stream: bool = False) -> dict:
    """
    构造 Ollama API 请求参数。
    普通聊天和流式聊天共用。
    """
    return {
        "model": OLLAMA_MODEL,
        "messages": messages,
        "stream": stream,
        "options": OLLAMA_OPTIONS,
    }


# save_chat_turn() 则负责保存一轮完整对话。
def save_chat_turn(conversation_id: str, user_message: str, ai_reply: str) -> None:
    """
    保存一轮完整对话。
    如果会话不存在，先创建会话，再保存用户消息和 AI 回复。
    """
    conversation = get_conversation(conversation_id)
    if conversation is None:
        create_conversation(conversation_id)

    add_message(conversation_id, "user", user_message)
    add_message(conversation_id, "assistant", ai_reply)


# 定义一个最简单的健康检查接口
# =========================
# 5. 健康检查接口
# =========================
@app.get("/health")
def health_check():
    return {
        "status": "OK",
        "message": "My AI Assistant backend is running",
        "model": OLLAMA_MODEL,
    }


# 定义聊天接口
# =========================
# 6. 多轮 AI 对话接口
# =========================
@app.post("/chat")
def chat(request: ChatRequest):
    # 1. 如果用户没有提供会话 ID，就自动生成
    conversation_id = request.conversation_id or str(uuid.uuid4())
    # 2. 构造完整聊天信息
    messages = build_ollama_messages(conversation_id, request.message)
    # 3.调用 Ollama 本地API
    ollama_api_url = f"{OLLAMA_BASE_URL}/api/chat"
    payload = build_ollama_payload(messages, stream=False)

    try:
        # 4. 向Ollama发送HTTP请求
        response = requests.post(ollama_api_url, json=payload, timeout=180)
        response.raise_for_status()

        result = response.json()

        ai_reply = result.get("message", {}).get("content", "").strip()

        if not ai_reply:
            raise HTTPException(status_code=502, detail="Ollama 返回了空回答")
        # 5. 只有模型成功回答后，才保存本轮消息
        save_chat_turn(conversation_id, request.message, ai_reply)

        # 6. 返回前端
        return {
            "conversation_id": conversation_id,
            "reply": ai_reply,
            "model": OLLAMA_MODEL,
        }

    except requests.exceptions.ConnectionError:
        raise HTTPException(
            status_code=503, detail="无法连接 Ollama，请检查 Ollama 是否正在运行"
        )
    except requests.exceptions.Timeout:
        raise HTTPException(status_code=504, detail="模型响应超时，请稍后重试")

    except requests.exceptions.HTTPError:
        raise HTTPException(
            status_code=502, detail=f"Ollama请求失败：{response.text[:500]}"
        )


# =========================
# 7. 流式多轮对话
# =========================
@app.post("/chat/stream")
def chat_stream(request: ChatRequest):
    # 1. 获取或生产会话 ID
    conversation_id = request.conversation_id or str(uuid.uuid4())
    # 2. 构造完整聊天消息
    messages = build_ollama_messages(conversation_id, request.message)
    # 3. 构造 Ollama 请求
    payload = build_ollama_payload(messages, stream=True)

    # async def：定义异步函数。
    # await：等待异步操作完成，但不会像普通同步等待那样阻塞整个事件循环。
    # full_reply：保存完整的 AI 回答。
    # done_received：记录 Ollama 是否真正完成生成。
    # timeout：配置不同阶段的超时时间。
    async def generate():
        ollama_api_url = f"{OLLAMA_BASE_URL}/api/chat"
        full_reply = ""
        done_received = False
        timeout = httpx.Timeout(connect=10, read=300, write=300, pool=10)
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                # 建立与 Ollama 的流式连接
                async with client.stream(
                    "POST", ollama_api_url, json=payload
                ) as response:
                    response.raise_for_status()
                    # 首先发送会话ID，通知前端本轮开始
                    yield format_sse(
                        {"type": "start", "conversation_id": conversation_id}
                    )
                    # 逐行读取 Ollama 的流式数据
                    # async for：持续读取模型回答
                    async for line in response.aiter_lines():
                        if not line:
                            continue
                        data = json.loads(line)

                        message = data.get("message", {})
                        content = message.get("content", "")
                        # 累计完整回答
                        if content:
                            full_reply += content
                            # 向前端发送 token
                            yield format_sse({"type": "token", "content": content})
                        # Ollama 最后一条数据会标记 done，用来判断模型是否真正完成生成
                        if data.get("done"):
                            done_received = True
                            break
                # 4. 只有 Ollama 正常完成生成，才保存完整对话
                if done_received and full_reply:
                    save_chat_turn(conversation_id, request.message, full_reply)
                # 5. 通知前端本轮结束
                if done_received:
                    yield format_sse(
                        {"type": "done", "conversation_id": conversation_id}
                    )
        except asyncio.CancelledError:
            # 客户段断开连接时，StreamingResponse 会取消生成任务
            # 重新抛出取消异常，让 async with 关闭 Ollama 连接
            # 不保存任何未完成的回答
            raise
        except httpx.TimeoutException:
            yield format_sse({"type": "error", "message": "模型响应超时"})
        except httpx.ConnectError:
            yield format_sse({"type": "error", "message": "无法连接 Ollama"})
        except httpx.HTTPError as exc:
            # exc!s 等价于 str(exc)
            yield format_sse({"type": "error", "message": f"Ollama 请求失败: {exc!s}"})
        except (ValueError, json.JSONDecodeError):
            yield format_sse({"type": "error", "message": "解析模型返回数据失败"})
    # 返回流式响应，StreamingResponse 是 FastAPI 提供的流式响应类
    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# =========================
# 8. 获取所有会话列表
# =========================
@app.get("/conversations")
def get_all_conversations():
    # 获取所有会话 ID
    conversations = repository_get_all_conversations()

    return {
        "conversations": [
            {
                "conversation_id": item["conversation_id"],
                "title": item["title"],
                "total": item["total"],
                "is_pinned": item["is_pinned"],
            }
            for item in conversations
        ],
        "total": len(conversations),
    }


# =========================
# 9. 查看单个会话历史
# =========================
@app.get("/conversations/{conversation_id}")
def get_conversations(conversation_id: str):
    """
    从 SQLite 获取指定会话及消息。
    """
    conversation = get_conversation(conversation_id)
    # 会话不存在时返回 404
    if conversation is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    return {
        "conversation_id": conversation_id,
        "messages": [
            {"role": message["role"], "content": message["content"]}
            for message in conversation["messages"]
        ],
        "total": conversation["total"],
    }


# =========================
# 10. 清空会话历史
# =========================
@app.delete("/conversations/{conversation_id}")
def delete_conversation(conversation_id: str):
    """
    从 SQLite 删除指定会话及其全部消息。
    """
    deleted = repository_delete_conversation(conversation_id)

    # 会话不存在时返回 404
    if not deleted:
        raise HTTPException(status_code=404, detail="会话不存在")
    return {"message": "会话历史已清空", "conversation_id": conversation_id}


# =========================
# 11. 重命名会话
# =========================
@app.patch("/conversations/{conversation_id}/title")
def rename_conversation(conversation_id: str, request: RenameConversationRequest):
    title = request.title.strip()

    if not title:
        raise HTTPException(status_code=422, detail="会话标题不能为空")

    if len(title) > 100:
        raise HTTPException(status_code=422, detail="会话标题不能超过100个字符")

    updated = update_conversation_title(conversation_id, title)

    if not updated:
        raise HTTPException(status_code=404, detail="会话不存在")

    return {
        "message": "会话标题已更新",
        "conversation_id": conversation_id,
        "title": title,
    }


# =========================
# 12. 更新会话置顶状态
# =========================
@app.patch("/conversations/{conversation_id}/pin")
def pin_conversation(conversation_id: str, request: PinConversationRequest):
    updated = update_conversation_pin(conversation_id, request.is_pinned)

    if not updated:
        raise HTTPException(status_code=404, detail="会话不存在")
    return {
        "message": ("会话已置顶" if request.is_pinned else "已取消置顶"),
        "conversation_id": conversation_id,
        "is_pinned": request.is_pinned,
    }
