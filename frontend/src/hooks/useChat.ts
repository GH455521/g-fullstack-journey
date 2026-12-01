import { useCallback, useRef, useState } from "react";
import type { Message } from "../types/chat";
import { createId } from "../utils/id";
import type { ChatRequest } from "../types/api";
import { getConversation, sendChatStream } from "../services/api";
import type { ChatStreamEvent } from "../types/stream";

// 实现聊天业务Hook
/**
 * useChat 将支持：
 * 1. sendMessage()：发送消息，沿用当前会话。
 * 2. loadConversation()：根据会话 ID 加载历史消息。
 * 3. newConversation()：清空当前聊天，准备开始新会话。
 */
interface UseChatReturn {
  messages: Message[];
  conversationId: string | null;
  isLoading: boolean;
  error: string | null;
  sendMessage: (content: string) => Promise<void>;
  stopGeneration: () => void;
  loadConversation: (conversationId: string) => Promise<void>;
  newConversation: () => void;
}

export function useChat(): UseChatReturn {
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [loadingConversationIds, setLoadingConversationIds] = useState<
    string[]
  >([]);
  /**
   * 为什么 error 要单独管理？
   * 因为流式请求可能有两类错误：
   * - HTTP 或网络错误：进入 catch。
   * - 后端通过 SSE 返回的 error 事件：进入 case 'error'。
   * 两种情况都需要让页面能够获取错误信息。
   */
  const [error, setError] = useState<string | null>(null);
  // 当前正在显示的会话 ID
  const activeConversationRef = useRef<string | null>(null);
  // 每个会话对应一个请求控制器
  const requestsRef = useRef(new Map<string, AbortController>());
  // 每个会话对应一份消息缓存
  const messagesCacheRef = useRef(new Map<string, Message[]>());

  // 更新指定会话的消息
  const updateConversationMessages = useCallback(
    (targetId: string, updater: (current: Message[]) => Message[]) => {
      const current = messagesCacheRef.current.get(targetId) ?? [];
      const next = updater(current);
      messagesCacheRef.current.set(targetId, next);

      // 只有当前正在显示的会话才更新页面
      if (activeConversationRef.current === targetId) {
        setMessages(next);
      }
    },
    [],
  );

  // useCallback: 缓存函数引用
  /**
   * useCallback 用于缓存函数，在依赖项没有变化时复用原来的函数。
   * useCallback 的作用就是：在依赖项没有发生变化的情况下，一直返回上一次创建的那个函数，保证引用地址不变。
   * 这里依赖：
   * - conversationId：下一次发送消息时，需要携带当前会话 ID。
   */
  // 发送消息
  const sendMessage = useCallback(
    async (content: string): Promise<void> => {
      const trimmedContent = content.trim();
      if (!trimmedContent) return;

      // 如果没有当前会话，则创建一个新的 ID
      const targetId = activeConversationRef.current ?? createId();

      // 同一个会话不允许重复发送
      if (requestsRef.current.has(targetId)) return;

      // 确保当前会话 ID 已经设置
      if (activeConversationRef.current !== targetId) {
        activeConversationRef.current = targetId;
        setConversationId(targetId);
      }

      // 1. 创建用户消息
      const userMessage: Message = {
        id: createId(),
        role: "user",
        content: trimmedContent,
      };

      // 2. 创建空的 AI 消息，等待流式内容
      // 因为 AI 的回答不是一次性返回，而是通过多个 token 逐步返回。方便后续逐步更新消息内容。
      const assistantMessage: Message = {
        id: createId(),
        role: "assistant",
        content: "",
      };

      // 更新对应会话的消息
      updateConversationMessages(targetId, (current) => [
        ...current,
        userMessage,
        assistantMessage,
      ]);
      // 为当前请求创建独立控制器
      // AbortController：控制某一个请求停止
      const controller = new AbortController();

      requestsRef.current.set(targetId, controller);
      setLoadingConversationIds((current) => [...current, targetId]);

      setError(null);

      // 3. 构建请求参数
      const requestData: ChatRequest = {
        message: trimmedContent,
        conversation_id: targetId,
      };

      try {
        // 4. 发送流式请求
        await sendChatStream(
          requestData,
          (event: ChatStreamEvent) => {
            // switch (event.type) 因为 ChatStreamEvent 是可辨识联合类型，所以 TypeScript 可以根据 event.type 自动推断当前事件的结构。
            // 例如，在 case 'token' 中，event.content 可以直接使用；在 case 'start' 中，event.conversation_id 可以直接使用。
            switch (event.type) {
              case "start":
              case "done": {
                if (activeConversationRef.current === targetId) {
                  setConversationId(event.conversation_id);
                }
                break;
              }
              case "token": {
                // 只更新当前 AI 消息，不重复创建消息
                /**
                 * 这里做了三件事：
                 * 1. prev 获取最新消息列表。
                 * 2. map() 遍历消息。
                 * 3. 只更新 ID 匹配的 AI 消息，其他消息保持不变。
                 * 这是 React 中更新数组状态的常见方式。
                 */
                updateConversationMessages(targetId, (current) =>
                  current.map((message) =>
                    message.id === assistantMessage.id
                      ? { ...message, content: message.content + event.content }
                      : message,
                  ),
                );
                break;
              }
              case "error": {
                if (activeConversationRef.current === targetId) {
                  setError(event.message);
                }
                break;
              }
            }
          },
          controller.signal,
        );
      } catch (requestError) {
        const isAborted =
          requestError instanceof Error && requestError.name === "AbortError";

        // 主动停止时保留已经生成的内容
        if (!isAborted) {
          const message =
            requestError instanceof Error
              ? requestError.message
              : "聊天请求失败";

          if (activeConversationRef.current === targetId) {
            setError(message);
          }
        }
      } finally {
        // 只清理当前请求自己的控制器
        if (requestsRef.current.get(targetId) === controller) {
          requestsRef.current.delete(targetId);
        }

        setLoadingConversationIds((current) =>
          current.filter((id) => id !== targetId),
        );
      }
    },
    [updateConversationMessages],
  );

  // 停止当前正在显示的会话
  const stopGeneration = useCallback((): void => {
    const targetId = activeConversationRef.current;

    if (!targetId) return;

    requestsRef.current.get(targetId)?.abort();
  }, []);

  // 加载历史会话
  const loadConversation = useCallback(
    async (targetId: string): Promise<void> => {
      // 立即切换当前会话
      activeConversationRef.current = targetId;

      setConversationId(targetId);
      setError(null);

      // 如果缓存中已有消息，直接显示
      const cachedMessages = messagesCacheRef.current.get(targetId);

      if (cachedMessages) {
        setMessages(cachedMessages);
        return;
      }

      setMessages([]);

      try {
        const response = await getConversation(targetId);

        // 将后端消息转换为前端 Message 类型
        const loadedMessages: Message[] = response.messages.map((message) => ({
          id: createId(),
          role: message.role,
          content: message.content,
        }));
        // 如果历史加载期间已经开始了新的聊天请求
        // 将数据库历史和当前缓存合并，避免覆盖新消息
        const currentMessages = messagesCacheRef.current.get(targetId);
        const finalMessages =
          requestsRef.current.has(targetId) && currentMessages
            ? [...loadedMessages, ...currentMessages]
            : loadedMessages;

        messagesCacheRef.current.set(targetId, finalMessages);

        // 避免异步加载完成后覆盖用户已经切换到的其他会话
        if (activeConversationRef.current === targetId) {
          setMessages(loadedMessages);
        }
      } catch (loadError) {
        const message =
          loadError instanceof Error ? loadError.message : "加载会话失败";
        if (activeConversationRef.current === targetId) {
          // 目前逻辑是请求成功后才替换消息。
          // 如果加载失败，页面会继续显示之前会话的消息，容易让用户误以为显示的是刚刚点击的会话。
          // 我们先采用一个简单方案：加载失败时清空消息和会话 ID。
          setMessages([]);
          setConversationId(null);
          activeConversationRef.current = null;
          setError(message);
        }
      }
    },
    [],
  );

  // 新建会话
  const newConversation = useCallback((): void => {
    // 不取消其他会话正在进行的生成
    activeConversationRef.current = null;

    setMessages([]);
    setConversationId(null);
    setError(null);
  }, []);

  return {
    messages,
    conversationId,
    // 只判断当前会话是否正在生成
    isLoading:
      conversationId !== null &&
      loadingConversationIds.includes(conversationId),
    error,
    sendMessage,
    stopGeneration,
    loadConversation,
    newConversation,
  };
}
