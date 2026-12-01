import { useState } from "react";
import type { KeyboardEvent } from "react";

interface ChatInputProps {
  // 支持同步和异步
  onSend: (content: string) => void | Promise<void>;
  onStop: () => void;
  disabled?: boolean;
}

function ChatInput({ onSend, onStop, disabled = false }: ChatInputProps) {
  const [input, setInput] = useState("");

  // 发送消息
  function handleSend(): void {
    const content = input.trim();

    // 内容为空或正在发送时，不执行发送
    if (!content || disabled) return;
    // 把消息发送给父组件
    void onSend(content);
    // 清空输入框
    setInput("");
  }
  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    // 不是 Enter，或者按下 Shift + Enter，直接交给 textarea 处理
    if (event.key !== "Enter" || event.shiftKey) {
      return;
    }
    // 中文输入法正在组合输入时，不触发发送
    const native = event.nativeEvent as unknown as {
      isComposing: boolean;
      keyCode?: number;
    };

    if (native.isComposing || native.keyCode === 229) {
      return;
    }

    // 阻止 textarea 默认换行
    event.preventDefault();

    handleSend();
  }
  return (
    <footer className="input-area">
      <div className="chat-input-container">
        <textarea
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="输入消息...（Enter 发送，Shift + Enter 换行）"
          rows={1}
        />
      </div>
      {disabled ? (
        <button type="button" onClick={onStop}>
          停止
        </button>
      ) : (
        <button type="button" onClick={handleSend} disabled={!input.trim()}>
          发送
        </button>
      )}
    </footer>
  );
}

export default ChatInput;
