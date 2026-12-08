import { memo } from 'react';

// Letters encode the sticker palette. Dots draw the seams between the 3×3 faces.
const PATTERN = [
  '                       ...',
  '                    ...eee...',
  '                 ...eeeeeeeee...',
  '              .......eeeeeee.......',
  '           ...cccccc....e....aaaaaa...',
  '         ...cccccccccc.....aaaaaaaaaa...',
  '      ..ff.....cccc....aaa....aaaa.....ff..',
  '   ..ffffffff.......aaaaaaaaa.......ffffffff..',
  ' ....ffffffff........aaaaaaa........ffffffff....',
  ' .aa....ff....eeeee.....a.....eeeee....ff....ff.',
  ' .aaaaa....eeeeeeeeeee.....eeeeeeeeeee....fffff.',
  ' .aaaaaa......eeeee.....a.....eeeee......ffffff.',
  ' ..aaaaa..ccc........aaaaaaa........bbb..fffff..',
  ' .....aa..cccccc....aaaaaaaaa....bbbbbb..ff.....',
  ' .ccc.....cccccc.ff....aaa....ee.bbbbbb.....eee.',
  ' .cccccc....cccc.fffff.....eeeee.bbbb....eeeeee.',
  ' .cccccc..a....c.fffffff.eeeeeee.b....e..eeeeee.',
  ' ...cccc..aaaa....ffffff.eeeeee....eeee..eeee...',
  ' .f....c..aaaaaa.....fff.eee.....eeeeee..e....d.',
  ' .ffff....aaaaaa.fff.........bbb.eeeeee....dddd.',
  ' .ffffff.....aaa.ffffff...bbbbbb.eee.....dddddd.',
  ' .ffffff..dd.....fffffff.bbbbbbb.....cc..dddddd.',
  '   ..fff..ddddd....fffff.bbbbb....ccccc..ddd..',
  '      ....dddddd.a....ff.bb....d.cccccc....',
  '         ..ddddd.aaaa.......dddd.ccccc..',
  '            ..dd.aaaaaaa.ddddddd.cc..',
  '               ..aaaaaaa.ddddddd..',
  '                  ..aaaa.dddd..',
  '                     ..a.d..',
  '                        .',
].join('\n');

const INKS: Record<string, { color: string; glyph: string }> = {
  a: { color: 'cream', glyph: '#' },
  b: { color: 'yellow', glyph: '=' },
  c: { color: 'red', glyph: '%' },
  d: { color: 'orange', glyph: '*' },
  e: { color: 'green', glyph: '+' },
  f: { color: 'blue', glyph: '@' },
};

export const AsciiCube = memo(function AsciiCube() {
  return (
    <pre className="status-cube-ascii" aria-hidden="true">
      {[...PATTERN.matchAll(/([a-f])\1*|[^a-f]+/g)].map(([run, letter], index) => {
        if (!letter) return run;
        const { color, glyph } = INKS[letter];
        return <span key={index} className="status-cube-ascii-ink" data-sticker={color}>{glyph.repeat(run.length)}</span>;
      })}
    </pre>
  );
});
