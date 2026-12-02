# 定义工具的参数结构和 Function Schema（功能模式）

# =========================
# 1. 定义工具参数模型
# =========================
from pydantic import BaseModel


class GetCurrentTimeArgs(BaseModel):
    """
    获取当前事件工具的参数

    这是一个无参数工具。
    后续有需要时，可以在这里定义更多参数模型
    """


# =========================
# 2. 定义 Ollama Function Schema
#   name：工具名称，模型通过它指定调用哪个工具。
#   description：工具用途，模型根据描述判断什么时候调用。
#   parameters：JSON Schema，告诉模型工具需要什么参数。
# =========================
GET_CURRENT_TIME_TOOL = {
    "type": "function",
    "function": {
        "name": "get_current_time",
        "description": "获取服务器当前的本地时间和时区信息",
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
}
# =========================
# 3. 统一导出工具列表
# =========================

AVAILABLE_TOOLS = [
    GET_CURRENT_TIME_TOOL,
]
