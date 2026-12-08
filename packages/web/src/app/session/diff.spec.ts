import { collapse, diffLines, toolDiffs } from './diff';

const compact = (before: string, after: string) => diffLines(before, after).map((l) => `${l.type[0]}:${l.text}`);

describe('diffLines', () => {
  it('marks changed lines between a shared prefix and suffix', () => {
    expect(compact('a\nb\nc\nd', 'a\nB\nc\nd')).toEqual(['s:a', 'd:b', 'a:B', 's:c', 's:d']);
  });

  it('handles insertion, deletion and empty sides', () => {
    expect(compact('a\nc', 'a\nb\nc')).toEqual(['s:a', 'a:b', 's:c']);
    expect(compact('a\nb\nc', 'a\nc')).toEqual(['s:a', 'd:b', 's:c']);
    expect(compact('', 'x\ny')).toEqual(['a:x', 'a:y']);
    expect(compact('x', '')).toEqual(['d:x']);
    expect(compact('same', 'same')).toEqual(['s:same']);
  });

  it('keeps unchanged lines that sit between two changes', () => {
    expect(compact('a\nk\nb', 'x\nk\ny')).toEqual(['d:a', 'a:x', 's:k', 'd:b', 'a:y']);
  });
});

describe('collapse', () => {
  it('replaces long unchanged runs with a gap and keeps three lines of context', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const after = before.map((line, i) => (i === 10 ? 'changed' : line));
    const out = collapse(diffLines(before.join('\n'), after.join('\n')));
    expect(out.map((l) => l.type)).toEqual(['gap', 'same', 'same', 'same', 'del', 'add', 'same', 'same', 'same', 'gap']);
    expect(out[0]?.text).toBe('7 unchanged lines');
    expect(out.at(-1)?.text).toBe('6 unchanged lines');
  });
});

describe('toolDiffs', () => {
  it('builds diffs for the file-changing tools only', () => {
    expect(toolDiffs('Edit', { file_path: '/a', old_string: 'x', new_string: 'y' })?.[0]).toMatchObject({ added: 1, removed: 1 });
    expect(toolDiffs('Write', { file_path: '/a', content: 'x\ny' })?.[0]).toMatchObject({ added: 2, removed: 0 });
    expect(toolDiffs('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }, { bad: 1 }] })?.length).toBe(1);
    expect(toolDiffs('Bash', { command: 'ls' })).toBeNull();
    expect(toolDiffs('Edit', { file_path: '/a' })).toBeNull();
  });
});
