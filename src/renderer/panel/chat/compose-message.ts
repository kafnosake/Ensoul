import type { ChatQuote } from './types';

/** 卡片保持指令格式，划词保持引用格式。只有最后的输入框正文可以指定收件人。 */
export function composeMessage(text: string, pictures: string[], quotes: ChatQuote[]) {
  const cards = quotes.filter(q => q.type === 'card').map(q => q.content.trim());
  const excerpts = quotes.filter(q => q.type === 'text').map(q =>
    q.content.trim().split('\n').map(line => `> ${line}`).join('\n'),
  );
  const combinedText = [...cards, ...excerpts, text].filter(Boolean).join('\n\n');
  const referenced = quotes.filter(q => q.type === 'image').map(q => q.content);
  return {
    combinedText,
    combinedPics: [...new Set([...referenced, ...pictures])],
    mentionOffset: combinedText.length - text.length,
  };
}
