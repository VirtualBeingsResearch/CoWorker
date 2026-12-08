import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { FACES, INITIAL_CUBE, randomTurn, sameVector, turnCube, type CubeTurn } from './cube-state';
import './status-cube.css';

const ROTATION_AXES = ['1, 0, 0', '0, 1, 0', '0, 0, 1'];

export function StatusCube({ label, visible }: { label: string; visible: boolean }) {
  const [cube, setCube] = useState(INITIAL_CUBE);
  const [turn, setTurn] = useState<CubeTurn | null>(null);
  const previousTurn = useRef<CubeTurn>(undefined);

  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let timer: ReturnType<typeof setTimeout> | undefined;

    function schedule() {
      clearTimeout(timer);
      if (motion.matches || document.hidden) {
        if (turn) setTurn(null);
      } else if (visible && !turn) {
        timer = setTimeout(() => {
          const nextTurn = randomTurn(previousTurn.current);
          previousTurn.current = nextTurn;
          setTurn(nextTurn);
        }, 1400 + Math.random() * 1200);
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
  }, [turn, visible]);

  function finishTurn() {
    if (!turn) return;
    setCube(current => turnCube(current, turn));
    setTurn(null);
  }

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
        <div className="status-cube-model">
          {stillPieces}
          {turn && (
            <div
              className="status-cube-turn"
              style={{ '--cube-axis': ROTATION_AXES[turn.axis], '--cube-angle': `${turn.direction * 90}deg` } as CSSProperties}
              onAnimationEnd={finishTurn}
            >
              {movingPieces}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
