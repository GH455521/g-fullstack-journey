// 管理会话、消息、请求和生成状态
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
   *
   * AbortController：控制某一个请求停止
   */
  const [error, setError] = useState<string | null>(null);
  // 记录用户当前正在查看哪个会话
  const activeConversationRef = useRef<string | null>(null);
  // 每个会话对应一个请求控制器
  const requestsRef = useRef(new Map<string, AbortController>());
  // 每个会话对应一份消息缓存
  const messagesCacheRef = useRef(new Map<string, Message[]>());

  // 更新指定会话的消息
  /**
   * (??)是空值合并运算符：如果左边是 null 或 undefined，就使用右边的空数组
   * updater 是一个函数，保留原本的消息，在追加一条新消息
   */
  const updateConversationMessages = useCallback(
    (targetId: string, updater: (current: Message[]) => Message[]) => {
      // 1. 获取置顶会话原本的消息
      const current = messagesCacheRef.current.get(targetId) ?? [];
      // 2. 根据 updater 计算新的消息
      const next = updater(current);
      // 3. 保存到对应会话的缓存
      messagesCacheRef.current.set(targetId, next);
      // 4. 只有当前显示的是这个会话，才更新页面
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
  // 发送消息的完整过程
  const sendMessage = useCallback(
    async (content: string): Promise<void> => {
      // 1. 检查输入，去除消息前后空格
      const trimmedContent = content.trim();
      if (!trimmedContent) return;

      // 2. 如果当前已有会话 ID，就继续使用。如果没有当前会话，则创建一个新的 ID
      const targetId = activeConversationRef.current ?? createId();

      // 3. 同一个会话不允许重复发送
      // Map.has() 用来判断 Map 中是否存在某个 key
      if (requestsRef.current.has(targetId)) return;

      // 4. 确保当前会话 ID 已经设置
      if (activeConversationRef.current !== targetId) {
        activeConversationRef.current = targetId;
        setConversationId(targetId);
      }

      // 5. 创建用户消息
      const userMessage: Message = {
        id: createId(),
        role: "user",
        content: trimmedContent,
      };

      // 6. 创建空的 AI 消息，等待流式内容
      // 因为 AI 的回答不是一次性返回，而是通过多个 token 逐步返回。方便后续逐步更新消息内容。
      const assistantMessage: Message = {
        id: createId(),
        role: "assistant",
        content: "",
      };

      // 7. 更新对应会话的消息(获取会话原来的消息，然后追加用户消息和 AI 消息)
      updateConversationMessages(targetId, (current) => [
        ...current,
        userMessage,
        assistantMessage,
      ]);
      // 8. 为当前请求创建独立控制器
      // 创建一个请求控制器（AbortController：控制某一个请求停止）
      const controller = new AbortController();
      // 把控制器与会话 ID 关联起来
      requestsRef.current.set(targetId, controller);
      // 把当前会话加入正在生成的列表
      setLoadingConversationIds((current) => [...current, targetId]);

      setError(null);

      // 9. 向后端发送请求，构建请求参数
      const requestData: ChatRequest = {
        message: trimmedContent,
        conversation_id: targetId,
      };

      try {
        // 10. 发送流式请求
        /**
         * requestData：发送给后端的数据
         * onEvent：收到流式时间时执行的回调函数
         * controller.signal：用于取消当前请求
         */
        await sendChatStream(
          requestData,
          (event: ChatStreamEvent) => {
            // switch (event.type) 因为 ChatStreamEvent 是可辨识联合类型，所以 TypeScript 可以根据 event.type 自动推断当前事件的结构。
            // 例如，在 case 'token' 中，event.content 可以直接使用；在 case 'start' 中，event.conversation_id 可以直接使用。
            switch (event.type) {
              // 开始和结束事件都会携带会话 ID，只有当前显示的是这个会话，才更新页面的 conversationId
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
                 * 2. map() 遍历消息数组，并返回一个新的数组。
                 * 3. 只更新 ID 匹配的 AI 消息，其他消息保持不变。
                 * 这是 React 中更新数组状态的常见方式。
                 * message.id === assistantMessage.id 判断当前遍历的消息是不是本次 AI 的消息
                 * 如果是：就保留原消息的其他属性，只把新 token 追加到原内容后面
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
        // 11. 处理请求取消和异常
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
        // 12. 清理请求
      } finally {
        // 只清理当前请求自己的控制器
        if (requestsRef.current.get(targetId) === controller) {
          requestsRef.current.delete(targetId);
        }
        // 从正在生成的会话列表中删除当前会话
        setLoadingConversationIds((current) =>
          current.filter((id) => id !== targetId),
        );
      }
    },
    [updateConversationMessages],
  );

  // 停止当前正在显示的会话
  const stopGeneration = useCallback((): void => {
    // 1. 获取当前正在查看的会话 ID
    const targetId = activeConversationRef.current;

    if (!targetId) return;
    // 2. 从 Map 中找到这个会话的请求控制器，如果找到，就调用 abort，没有就不执行
    requestsRef.current.get(targetId)?.abort();
  }, []);

  // 加载历史会话
  const loadConversation = useCallback(
    async (targetId: string): Promise<void> => {
      // 1. 立即切换当前会话
      activeConversationRef.current = targetId;

      setConversationId(targetId);
      setError(null);

      // 2. 如果缓存中已有消息，直接显示
      const cachedMessages = messagesCacheRef.current.get(targetId);

      if (cachedMessages) {
        setMessages(cachedMessages);
        return;
      }
      // 3. 如果没有缓存，先清空当前页面消息
      setMessages([]);

      try {
        // 4. 再从后端读取历史会话
        const response = await getConversation(targetId);

        // 将后端消息转换为前端 Message 类型
        const loadedMessages: Message[] = response.messages.map((message) => ({
          // 后端历史消息可能没有前端需要的 ID，所以使用 createdId() 为每条消息生成 ID
          id: createId(),
          role: message.role,
          content: message.content,
        }));
        // 如果历史加载期间已经开始了新的聊天请求
        // 将数据库历史和当前缓存合并，避免覆盖新消息
        const currentMessages = messagesCacheRef.current.get(targetId);
        // 这里考虑了一个特殊情况：用户切换到 B 后，B 的历史记录还没有加载完成，就已经发送了新消息。这时候缓存中可能已经有新消息。
        // 因此：
        //   - loadedMessages 是数据库里的历史消息。
        //   - currentMessages 是当前会话的本地缓存消息。
        //   - finalMessages 是合并后的消息。
        const finalMessages =
          requestsRef.current.has(targetId) && currentMessages
            ? [...loadedMessages, ...currentMessages]
            : loadedMessages;

        messagesCacheRef.current.set(targetId, finalMessages);

        // 避免异步加载完成后覆盖用户已经切换到的其他会话
        if (activeConversationRef.current === targetId) {
          setMessages(finalMessages);
        }
      } catch (loadError) {
        const message =
          loadError instanceof Error ? loadError.message : "加载会话失败";
        if (activeConversationRef.current === targetId) {
          // 如果这个会话已经开始生成，不要因为历史加载失败，就清空当前会话状态，否则会影响正在进行的请求
          if (requestsRef.current.has(targetId)) {
            setError(message);
            return;
          }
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
    // 1. 将当前会话设置为空，不取消其他会话正在进行的生成
    activeConversationRef.current = null;
    // 2. 清空当前显示的消息
    setMessages([]);
    // 3. 清空当前会话 ID
    setConversationId(null);
    // 4. 清空错误信息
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
