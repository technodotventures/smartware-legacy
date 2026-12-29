// Layer 3 — Words in languages the search tokenizer cannot split or stem

/** Written without spaces, and split by the tokenizer at every vowel mark. */
const SOUTHEAST_ASIAN = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** A Korean noun and the particle written onto its end: "서울에서" is "서울" and "에서". */
const KOREAN_PARTICLE = /^(\p{Script=Hangul}{2,}?)(?:에서는|에서도|에게서|으로는|까지는|부터는|에서|에게|에는|에도|한테|으로|까지|부터|보다|처럼|이랑|이나|하고|은|는|이|가|을|를|에|의|도|와|과|로|만|랑)$/u;

const FUNCTION_WORDS = new Set([
  // Chinese
  '我 你 您 他 她 它 我们 我們 你们 你們 他们 他們 我的 你的 他的 她的 的 地 得 了 着 過 过 吗 嗎 呢 吧 啊 是 在 和 与 與 就 也 都 还 還',
  '这 這 那 这个 這個 那个 那個 哪 哪个 哪個 哪里 哪裡 哪儿 哪些 什么 什麼 什么时候 什麼時候 谁 誰 谁是 誰是 怎么 怎麼 怎么样 怎麼樣 如何 为什么 為什麼 几 幾 多少 多少钱 多少錢',
  // Japanese
  'は が を に で と も の へ や か ね よ な から まで より です ます まし でし た て だ い いる ある する し さ れ んで ください',
  '私 僕 俺 あなた これ それ あれ この その あの どこ どれ どの どちら どう 何 なに なん だれ いつ なぜ いくら いくつ 何時',
  // Thai
  'ฉัน ผม ดิฉัน เรา คุณ เขา เธอ มัน ที่ ซึ่ง ของ และ หรือ ใน คือ เป็น อยู่ จะ ได้ ให้ ก็ มี นี้ นั้น ครับ ค่ะ คะ ไหม',
  'ที่ไหน ไหน อะไร ใคร เมื่อ ไหร่ เมื่อไหร่ เมื่อไร ทำไม อย่างไร ยังไง เท่า เท่าไร เท่าไหร่ กี่',
  // Korean
  '나 저 내 제 나는 저는 내가 제가 나를 저를 나의 저의 우리 그 이 좀 무엇 뭐 뭘 뭐가 뭐예요 무슨 어떤 어느 어디 어디예요 언제 언제예요 누구 누가 누구예요',
  '왜 어떻게 어때 어때요 얼마 얼마나 얼마예요 몇 있어 있어요 있나요 있습니까 이에요 예요 입니까 인가요',
].flatMap(words => words.split(' ')));

const segmenter = new Intl.Segmenter('en', { granularity: 'word' });

function segment(text: string): string[] {
  return [...segmenter.segment(text)].filter(part => part.isWordLike).map(part => part.segment);
}

/** The words of a text the tokenizer would break into fragments, separated by spaces for the index. */
export function spacedWords(text: string): string {
  return SOUTHEAST_ASIAN.test(text) ? segment(text).join(' ') : '';
}

/** Split tokenizer words into the words a person would look for, without particles or question words. */
export function contentWords(tokens: string[]): string[] {
  const words = tokens.flatMap(token => UNSPACED.test(token) ? segment(token) : token.replace(KOREAN_PARTICLE, '$1'));
  const content = words.filter(word => !FUNCTION_WORDS.has(word));
  return [...new Set(content.length > 0 ? content : words)];
}
