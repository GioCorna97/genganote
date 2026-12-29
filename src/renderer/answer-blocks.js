'use strict';

// Uno stesso confine fra testo e sorgente per la chat e le azioni.
// Conserva gli spazi e gli a capo dei frammenti, anche con una risposta interrotta.
function answerBlocks(src) {
  const blocks = [];
  let fence = '', lang = '', text = '', offset = 0, start = 0;
  const flush = () => {
    if (text || fence) blocks.push({ code: !!fence, lang, text, start });
    text = '';
  };
  for (const line of String(src || '').match(/[^\n]*\n|[^\n]+$/g) || []) {
    const m = line.match(/^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?\n?$/);
    if (!fence && m) {
      flush();
      fence = m[1];
      lang = m[2].trim().split(/\s/)[0].slice(0, 30);
      start = offset + line.length;
    } else if (fence && m && !m[2].trim() && m[1].startsWith(fence)) {
      flush();
      fence = lang = '';
      start = offset + line.length;
    } else text += line;
    offset += line.length;
  }
  flush();
  return blocks;
}

function answerActions(src) {
  for (const block of answerBlocks(src)) {
    if (block.code) continue;
    // Un esempio letterale nel codice non è un'istruzione per il bot.
    const plain = block.text.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, match => ' '.repeat(match.length));
    const match = /<actions>([\s\S]*?)<\/actions>/.exec(plain);
    if (match) {
      const start = block.start + match.index;
      const end = start + match[0].length;
      return { json: src.slice(start + '<actions>'.length, end - '</actions>'.length),
        answer: (src.slice(0, start) + src.slice(end)).trim() };
    }
  }
  return null;
}

if (typeof module !== 'undefined') module.exports = { answerBlocks, answerActions };
