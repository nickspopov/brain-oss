// Search token pipeline: Russian and English word forms, mixed text, query parsing,
// safety of the MATCH expression, snippets.
import { describe, expect, it } from 'vitest';
import { buildSnippet, indexTerm } from '../../src/core/search/query.js';
import { countTerm, matchExpr, parseQuery, stems, stemWord, tokenize } from '../../src/core/search/tokenize.js';

describe('tokenize', () => {
  it('Russian word forms share a stem', () => {
    const groups = [
      ['рецепт', 'рецепты', 'рецептов', 'рецептами', 'рецепте'],
      ['настройка', 'настройки', 'настройку', 'настройкой'],
      ['бэкап', 'бэкапы', 'бэкапа', 'бэкапов'],
      ['сервер', 'сервера', 'серверов', 'серверами'],
      ['документ', 'документы', 'документов', 'документами'],
      ['ключ', 'ключи', 'ключей'],
    ];
    for (const g of groups) expect(new Set(g.map((w) => stemWord(w))), g.join(',')).toHaveProperty('size', 1);
  });

  it('English word forms share a stem', () => {
    const groups = [
      ['deploy', 'deploys', 'deployed', 'deploying'],
      ['connect', 'connection', 'connections', 'connected'],
      ['run', 'running', 'runs'],
      ['token', 'tokens'],
    ];
    for (const g of groups) expect(new Set(g.map((w) => stemWord(w))), g.join(',')).toHaveProperty('size', 1);
  });

  it('lower case, ё → е, NFC', () => {
    expect(stemWord('ЁЛКА')).toBe(stemWord('елка'));
    expect(stemWord('Café')).toBe(stemWord('café'));
    expect(stemWord('DEPLOY')).toBe('deploy');
  });

  it('tokens are runs of letters and digits; punctuation splits', () => {
    expect(stems('gmail.py')).toEqual(['gmail', 'py']);
    expect(stems('harness-open')).toEqual([stemWord('harness'), stemWord('open')]);
    expect(stems('v2_final, 2024-11-14')).toEqual(['v2', 'final', '2024', '11', '14']);
  });

  it('single letters are dropped, single digits kept, long tokens cut to 64', () => {
    expect(stems('a b c 1 2 x')).toEqual(['1', '2']);
    const long = 'z'.repeat(100);
    expect(stems(long)[0]!.length).toBeLessThanOrEqual(64);
  });

  it('mixed-script and numeric tokens are kept as is', () => {
    expect(stemWord('vpnсервер')).toBe('vpnсервер');
    expect(stemWord('42')).toBe('42');
    expect(stems('Админ deploys сервера')).toEqual([stemWord('админ'), 'deploy', stemWord('сервер')]);
  });

  it('positions point at the source words', () => {
    const text = 'Привет,  мир! Hello';
    for (const t of tokenize(text)) expect(stemWord(text.slice(t.start, t.end))).toBe(t.stem);
  });
});

describe('parseQuery', () => {
  it('words, quoted phrases, punctuated fragments; prefix on the last word ≥ 3', () => {
    const q = parseQuery('рецепты "launch code" gmail.py depl');
    expect(q).toEqual([
      { stems: [stemWord('рецепты')], prefix: false, text: 'рецепты' },
      { stems: ['launch', 'code'], prefix: false, text: 'launch code' },
      { stems: ['gmail', 'py'], prefix: false, text: 'gmail.py' },
      { stems: [stemWord('depl')], prefix: true, text: 'depl' },
    ]);
    expect(parseQuery('(curfew?)')[0]!.text).toBe('curfew');
    expect(parseQuery('ab')[0]!.prefix).toBe(false);
    expect(parseQuery('"exact"')[0]!.prefix).toBe(false);
    expect(parseQuery('!!! ... ---')).toEqual([]);
  });

  it('duplicates are merged', () => {
    expect(parseQuery('рецепт рецепты')).toHaveLength(1);
  });

  it('FTS5 syntax in the query never reaches MATCH as syntax', () => {
    const hostile = 'NEAR(a b) OR title:x AND NOT "y" * ^z {col} ) ( "';
    const expr = matchExpr(parseQuery(hostile), 'AND');
    // Only quoted stems separated by AND, with an optional asterisk after the closing quote.
    expect(expr).toMatch(/^("[\p{L}\p{N} ]+"\*?)( AND "[\p{L}\p{N} ]+"\*?)*$/u);
  });

  it('countTerm counts words, phrases and prefixes', () => {
    const seq = ['launch', 'code', 'word', 'launch', 'codex'];
    expect(countTerm(seq, { stems: ['launch'], prefix: false })).toBe(2);
    expect(countTerm(seq, { stems: ['launch', 'code'], prefix: false })).toBe(1);
    expect(countTerm(seq, { stems: ['launch', 'code'], prefix: true })).toBe(2);
    expect(countTerm(seq, { stems: ['cod'], prefix: true })).toBe(2);
  });
});

describe('snippet', () => {
  it('window with the most distinct matches, highlights on source words', () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(30);
    const text = `${filler}Бэкапы делаются ночью.\n\nКлюч шифрования лежит в сейфе. ${filler}`;
    const s = buildSnippet(text, parseQuery('бэкап ключ'));
    expect(s.text.length).toBeLessThanOrEqual(240);
    const marked = s.highlights.map(([a, b]) => s.text.slice(a, b));
    expect(marked).toEqual(['Бэкапы', 'Ключ']);
    expect(s.text).not.toMatch(/\n/);
  });

  it('no match in the body → the beginning; empty text → empty snippet', () => {
    expect(buildSnippet('First line.\nSecond.', parseQuery('absent')).text).toBe('First line. Second.');
    expect(buildSnippet('', parseQuery('x y'))).toEqual({ text: '', highlights: [] });
  });

  describe('a long document', () => {
    const filler = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} describes the harbour, its piers and the weather.`).join('\n\n');
    const doc = (deep: string) => `# Deploy guide\n\nSummary: how to deploy, when to deploy, who may deploy.\n\n${filler}\n\n${deep}\n\n${filler}\n`;
    const marked = (s: { text: string; highlights: [number, number][] }) => s.highlights.map(([a, b]) => s.text.slice(a, b));

    it('shows the passage with the most distinct words, from the start of its line, not the title or the summary', () => {
      const s = buildSnippet(doc('Before the holidays the deploy curfew starts at 22:00 sharp.'), parseQuery('deploy curfew'));
      expect(s.text).toMatch(/^Before the holidays the deploy curfew starts at 22:00 sharp\. Paragraph 0/);
      expect(marked(s)).toEqual(['deploy', 'curfew']);
      expect(s.text.length).toBeLessThanOrEqual(240);
    });

    it('a title that has the word too does not win over the body', () => {
      const s = buildSnippet(`# Curfew\n\n${filler}\n\nThe curfew starts at 22:00.\n`, parseQuery('curfew'));
      expect(s.text).toContain('The curfew starts at 22:00.');
      expect(marked(s)).toEqual(['curfew']);
      expect(s.text.length).toBeGreaterThan(150); // the end of the text: earlier lines fill the snippet
      // Only the title has it: the first body lines.
      expect(buildSnippet(`# Curfew\n\nFirst line.\n${filler}`, parseQuery('curfew')).text).toMatch(/^First line\. Paragraph 0/);
    });

    it('Russian word forms', () => {
      const s = buildSnippet(doc('Перед праздниками действует запрет на выкладки: с 22:00 серверы не трогаем.'), parseQuery('запреты выкладка сервер'));
      expect(s.text).toMatch(/^Перед праздниками действует запрет/);
      expect(marked(s)).toEqual(['запрет', 'выкладки', 'серверы']);
    });

    it('a row of a table and a line of a code block', () => {
      const table = '| Window | Rule |\n| --- | --- |\n| Night | curfew from 22:00, no deploy |\n| Day | open |';
      const t = buildSnippet(doc(table), parseQuery('deploy curfew'));
      expect(t.text).toMatch(/^\| Night \| curfew from 22:00, no deploy \| \| Day \| open \|/);
      expect(marked(t)).toEqual(['curfew', 'deploy']);
      const code = '```sh\nexport REGION=north\nferryctl deploy --ignore-curfew\n```';
      const c = buildSnippet(doc(code), parseQuery('ferryctl curfew'));
      expect(c.text).toMatch(/^ferryctl deploy --ignore-curfew ```/);
      expect(marked(c)).toEqual(['ferryctl', 'curfew']);
    });

    it('a phrase counts only as a whole; a Latin word is found with and without diacritics', () => {
      const s = buildSnippet(doc('A launch here, a code there.\n\nThe launch code is in the safe.'), parseQuery('"launch code"'));
      expect(s.text).toMatch(/^The launch code is in the safe\./);
      expect(marked(s)).toEqual(['launch', 'code']);
      expect(marked(buildSnippet(doc('The café opens at nine.'), parseQuery('cafe')))).toEqual(['café']);
    });

    it('a match in a very long line is shown with a little text before it', () => {
      const line = `${'lorem ipsum '.repeat(100)}curfew ${'dolor sit '.repeat(100)}`;
      const s = buildSnippet(line, parseQuery('curfew'));
      expect(marked(s)).toEqual(['curfew']);
      expect(s.highlights[0]![0]).toBeLessThanOrEqual(40);
    });
  });

  it('does not split surrogate pairs', () => {
    const text = '🧠'.repeat(300) + ' мозг ' + '🧠'.repeat(300);
    const s = buildSnippet(text, parseQuery('мозг'));
    expect(s.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(s.highlights.map(([a, b]) => s.text.slice(a, b))).toEqual(['мозг']);
  });
});

describe('indexTerm (stem → term of the FTS5 vocabulary)', () => {
  it('drops Latin diacritics like unicode61, keeps Cyrillic', () => {
    expect(indexTerm('café')).toBe('cafe');
    expect(indexTerm('naïv')).toBe('naiv');
    expect(indexTerm('мой')).toBe('мой');
    expect(indexTerm('brain2')).toBe('brain2');
  });
});
