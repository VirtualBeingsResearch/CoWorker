import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { FACES, INITIAL_CUBE, randomTurn, sameVector, turnCube, type CubeTurn } from './cube-state';
import './status-cube.css';

const ROTATION_AXES = ['1, 0, 0', '0, 1, 0', '0, 0, 1'];

type Orientation = { pitch: number; yaw: number };
type Move = { kind: 'layer'; turn: CubeTurn } | { kind: 'whole'; target: Orientation };

function nextOrientation({ yaw }: Orientation): Orientation {
  const direction = Math.random() < 0.5 ? -1 : 1;
  const tilt = Math.random() < 0.5 ? -1 : 1;
  return { pitch: tilt * (18 + Math.random() * 19), yaw: yaw + direction * (70 + Math.random() * 70) };
}

export function StatusCube({ label, visible }: { label: string; visible: boolean }) {
  const [cube, setCube] = useState(INITIAL_CUBE);
  const [orientation, setOrientation] = useState<Orientation>({ pitch: -25, yaw: -34 });
  const [move, setMove] = useState<Move | null>(null);
  const previousTurn = useRef<CubeTurn>(undefined);
  const turnsUntilReorientation = useRef(3);

  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let timer: ReturnType<typeof setTimeout> | undefined;

    function schedule() {
      clearTimeout(timer);
      if (motion.matches || document.hidden) {
        if (move) setMove(null);
      } else if (visible && !move) {
        timer = setTimeout(() => {
          if (turnsUntilReorientation.current === 0) {
            setMove({ kind: 'whole', target: nextOrientation(orientation) });
          } else {
            setMove({ kind: 'layer', turn: randomTurn(previousTurn.current) });
          }
        }, 600 + Math.random() * 350);
      }
    }

    schedule();
    motion.addEventListener('change', schedule);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      clearTimeout(timer);
      motion.removeEventListener('change', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [move, orientation, visible]);

  function finishMove() {
    if (!move) return;
    if (move.kind === 'layer') {
      const { turn } = move;
      previousTurn.current = turn;
      turnsUntilReorientation.current -= 1;
      setCube(current => turnCube(current, turn));
    } else {
      const { pitch, yaw } = move.target;
      turnsUntilReorientation.current = 3 + Math.floor(Math.random() * 3);
      setOrientation({ pitch, yaw: yaw % 360 });
    }
    setMove(null);
  }

  const turn = move?.kind === 'layer' ? move.turn : null;
  const target = move?.kind === 'whole' ? move.target : null;

  const stillPieces = [];
  const movingPieces = [];
  for (const piece of cube) {
    const [x, y, z] = piece.position;
    const element = (
      <div
        className="status-cube-piece"
        key={piece.id}
        style={{ '--cube-x': x, '--cube-y': y, '--cube-z': z } as CSSProperties}
      >
        {FACES.map(face => {
          const color = piece.stickers.find(sticker => sameVector(sticker.normal, face.normal))?.color;
          return <div className={`status-cube-face status-cube-face-${face.name}`} key={face.name} data-sticker={color} />;
        })}
      </div>
    );
    if (turn && piece.position[turn.axis] === turn.layer) movingPieces.push(element);
    else stillPieces.push(element);
  }

  return (
    <div className="avatar-wrap status-cube-stage" role="img" aria-label={label}>
      <div className="status-cube-view" aria-hidden="true">
        <div
          className="status-cube-model"
          data-reorienting={target ? true : undefined}
          style={{
            '--cube-pitch': `${orientation.pitch}deg`,
            '--cube-yaw': `${orientation.yaw}deg`,
            '--cube-target-pitch': target && `${target.pitch}deg`,
            '--cube-target-yaw': target && `${target.yaw}deg`,
          } as CSSProperties}
          onAnimationEnd={event => {
            if (event.target === event.currentTarget) finishMove();
          }}
        >
          {stillPieces}
          {turn && (
            <div
              className="status-cube-turn"
              style={{ '--cube-axis': ROTATION_AXES[turn.axis], '--cube-angle': `${turn.direction * 90}deg` } as CSSProperties}
              onAnimationEnd={finishMove}
            >
              {movingPieces}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
