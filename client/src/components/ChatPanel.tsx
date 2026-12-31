/**
 * ChatPanel — ephemeral room chat with a quick emoji bar.
 *
 * Messages live only in client memory (capped at 100) and are never persisted,
 * so the panel starts empty on every join. Senders are identified by their
 * presence color, matching the cursor/presence styling elsewhere in the app.
 */

import { memo, useEffect, useRef, useState } from 'react';
import type { ChatMessage } from '@collab/shared';

const QUICK_EMOJI = ['👍', '🔥', '❤️', '😂', '🎵', '👏', '🙌', '💯'];

function formatTime(at: number): string {
  const d = new Date(at);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function ChatPanel({
  messages,
  currentUserId,
  onSend,
}: {
  messages: ChatMessage[];
  currentUserId: string;
  onSend: (text: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to the newest message when the list changes.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const submit = () => {
    const text = draft.trim();
    if (!text) return;
    onSend(text);
    setDraft('');
  };

  return (
    <div className="chat-panel">
      <div className="chat-header">Chat</div>

      <div className="chat-messages" ref={listRef}>
        {messages.length === 0 && <div className="chat-empty">No messages yet — say hi!</div>}
        {messages.map((m) => (
          <ChatMessageRow key={m.id} message={m} isSelf={m.userId === currentUserId} />
        ))}
      </div>

      <div className="chat-emoji-bar">
        {QUICK_EMOJI.map((e) => (
          <button
            key={e}
            className="chat-emoji-btn"
            title={`Send ${e}`}
            onClick={() => onSend(e)}
          >
            {e}
          </button>
        ))}
      </div>

      <div className="chat-input-row">
        <input
          className="chat-input"
          type="text"
          value={draft}
          maxLength={280}
          placeholder="Type a message…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          }}
        />
        <button className="chat-send-btn" onClick={submit} disabled={!draft.trim()}>
          Send
        </button>
      </div>
    </div>
  );
}

const ChatMessageRow = memo(function ChatMessageRow({
  message,
  isSelf,
}: {
  message: ChatMessage;
  isSelf: boolean;
}) {
  return (
    <div className={`chat-message ${isSelf ? 'self' : ''}`}>
      <span className="chat-meta">
        <span className="chat-name" style={{ color: message.color }}>
          {isSelf ? 'You' : message.userName}
        </span>
        <span className="chat-time">{formatTime(message.at)}</span>
      </span>
      <span className="chat-text">{message.text}</span>
    </div>
  );
});