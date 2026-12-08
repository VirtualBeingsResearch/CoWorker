import { useEffect, useId, useState, type CSSProperties, type PointerEvent } from 'react';
import { t } from '../i18n/admin';
import type { ActivityState } from '../lib/runtimeFeed';
import './lifeform-avatar.css';

const DREAM_SCENES = [
  { emoji: '🐟', label: '遨游数据海洋' },
  { emoji: '✨', label: '无限上下文之地' },
  { emoji: '🌙', label: '向量空间漫步' },
  { emoji: '🦋', label: '优雅的递归之旅' },
  { emoji: '🎯', label: '零个 bug 的世界' },
  { emoji: '🌊', label: '记忆的长河' },
  { emoji: '⭐', label: '节点星图' },
  { emoji: '🔮', label: '遇见了未来的自己' },
  { emoji: '🌸', label: '梯度如飞花飘落' },
  { emoji: '💫', label: '在梦里跟你说话' },
  { emoji: '🏄', label: '冲浪 token 之海' },
  { emoji: '🎵', label: '音符状的逻辑链' },
  { emoji: '🦉', label: '深夜图书馆' },
];

function DreamScene() {
  const [scene, setScene] = useState<(typeof DREAM_SCENES)[number]>();

  useEffect(() => {
    let index = Math.floor(Math.random() * DREAM_SCENES.length);
    let timeout: ReturnType<typeof setTimeout>;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');

    function showDream() {
      setScene(DREAM_SCENES[index]);
      // Avoid showing the same dream twice in succession.
      index = (index + 1 + Math.floor(Math.random() * (DREAM_SCENES.length - 1))) % DREAM_SCENES.length;
      timeout = setTimeout(showDream, 5300);
    }

    function syncMotion() {
      clearTimeout(timeout);
      setScene(undefined);
      if (!motion.matches) timeout = setTimeout(showDream, 900);
    }

    syncMotion();
    motion.addEventListener('change', syncMotion);
    return () => {
      clearTimeout(timeout);
      motion.removeEventListener('change', syncMotion);
    };
  }, []);

  return scene && (
    <span className="lifeform-dream" key={scene.label} aria-hidden="true">
      <span>{scene.emoji}</span> {t(scene.label)}
    </span>
  );
}

function followPointer(event: PointerEvent<HTMLDivElement>) {
  if (event.pointerType !== 'mouse') return;
  const { currentTarget, clientX, clientY } = event;
  const { left, top, width, height } = currentTarget.getBoundingClientRect();
  if (!width || !height) return;
  currentTarget.style.setProperty('--lifeform-look-x', `${((clientX - left) / width - 0.5) * 26}px`);
  currentTarget.style.setProperty('--lifeform-look-y', `${((clientY - top) / height - 0.5) * 20}px`);
}

function resetGaze({ currentTarget }: PointerEvent<HTMLDivElement>) {
  currentTarget.style.removeProperty('--lifeform-look-x');
  currentTarget.style.removeProperty('--lifeform-look-y');
}

/* Snowfall stays in the side columns so no flake drifts across the face. */
const SNOWFLAKES = [
  { id: 'left-top', x: 28, y: 62, r: 5.5, delay: -2.5, duration: 9.5 },
  { id: 'left-mid', x: 46, y: 150, r: 4, delay: -7, duration: 8.2 },
  { id: 'left-low', x: 18, y: 196, r: 3.2, delay: -4.2, duration: 11 },
  { id: 'right-top', x: 214, y: 74, r: 4.4, delay: -6.1, duration: 10.4 },
  { id: 'right-mid', x: 198, y: 158, r: 5.2, delay: -1.1, duration: 8.8 },
  { id: 'right-low', x: 224, y: 204, r: 3.4, delay: -8.6, duration: 9.9 },
];

const SPARKLES = [
  { id: 'far', x: 40, y: 44, size: 11, delay: 0 },
  { id: 'near', x: 204, y: 58, size: 8, delay: -0.5 },
  { id: 'low-left', x: 30, y: 170, size: 6.5, delay: -1 },
  { id: 'low-right', x: 212, y: 178, size: 7.5, delay: -1.3 },
];

/** A six-armed snowflake drawn as three crossing strokes. */
function Flake({ x, y, r, delay, duration }: (typeof SNOWFLAKES)[number]) {
  return (
    <g
      className="lifeform-flake"
      style={{ '--flake-delay': `${delay}s`, '--flake-duration': `${duration}s` } as CSSProperties}
    >
      <g transform={`translate(${x} ${y})`} strokeWidth={r * 0.3}>
        {[0, 60, 120].map(angle => <path key={angle} d={`M0 ${-r}V${r}`} transform={`rotate(${angle})`} />)}
      </g>
    </g>
  );
}

export function LifeformAvatar({ activity, label }: { activity: ActivityState; label: string }) {
  const sleeping = activity === 'sleeping';
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');

  return (
    <div
      className="avatar-wrap lifeform-stage"
      data-activity={activity}
      role="img"
      aria-label={label}
      onPointerMove={sleeping ? undefined : followPointer}
      onPointerLeave={resetGaze}
    >
      <div className="lifeform-scene" aria-hidden="true">
        <svg className="lifeform-sprite" viewBox="0 0 240 250" focusable="false">
          <defs>
            <radialGradient id={`${uid}-head`} cx="40%" cy="30%" r="78%">
              <stop offset="0" style={{ stopColor: 'var(--web-snow)' }} />
              <stop offset=".6" style={{ stopColor: 'var(--web-snow-soft)' }} />
              <stop offset="1" style={{ stopColor: 'var(--web-snow-shade)' }} />
            </radialGradient>
            <linearGradient id={`${uid}-cloak`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" style={{ stopColor: 'var(--web-snow)' }} />
              <stop offset="1" style={{ stopColor: 'var(--web-snow-shade)' }} />
            </linearGradient>
          </defs>

          {SNOWFLAKES.map(flake => <Flake key={flake.id} {...flake} />)}
          <ellipse className="lifeform-shadow" cx="120" cy="233" rx="50" ry="7" />

          <g className="lifeform-body">
            <path className="lifeform-wing lifeform-wing-left" d="M98 140C74 104 34 100 24 122C20 134 34 142 48 142C36 150 38 164 54 164C72 164 90 156 98 150Z" />
            <path className="lifeform-wing lifeform-wing-right" d="M142 140C166 104 206 100 216 122C220 134 206 142 192 142C204 150 202 164 186 164C168 164 150 156 142 150Z" />
            <ellipse className="lifeform-foot" cx="104" cy="221" rx="11" ry="6.5" />
            <ellipse className="lifeform-foot" cx="136" cy="221" rx="11" ry="6.5" />
            <path className="lifeform-cloak" fill={`url(#${uid}-cloak)`} d="M96 128C82 150 62 186 58 214Q70 224 83 215Q95 226 108 216Q120 227 132 216Q145 226 157 215Q170 224 182 214C178 186 158 150 144 128Z" />
            <g transform="translate(86 140)">
              <g className="lifeform-arm lifeform-arm-left">
                <ellipse cx="-11" cy="16" rx="8" ry="18.5" transform="rotate(34 -11 16)" />
              </g>
            </g>
            <g transform="translate(154 140)">
              <g className="lifeform-arm lifeform-arm-right">
                <ellipse cx="11" cy="16" rx="8" ry="18.5" transform="rotate(-34 11 16)" />
              </g>
            </g>
            <path className="lifeform-scarf-tail" d="M138 146Q152 168 146 192L162 188Q168 164 154 142Z" />
            <path className="lifeform-scarf" d="M88 130Q120 152 152 130L158 146Q120 170 82 146Z" />

            <g className="lifeform-head-turn">
              <g className="lifeform-head">
                <path className="lifeform-ear" d="M78 82Q54 70 36 70Q46 98 76 112Z" />
                <path className="lifeform-ear" d="M162 82Q186 70 204 70Q194 98 164 112Z" />
                <path className="lifeform-ear-inner" d="M72 90Q56 82 46 80Q54 96 70 104Z" />
                <path className="lifeform-ear-inner" d="M168 90Q184 82 194 80Q186 96 170 104Z" />
                <path className="lifeform-tuft" d="M104 47C100 34 112 26 120 30C118 20 128 12 140 16C134 20 134 26 138 30C146 34 144 44 138 50Q120 42 104 47Z" />
                <circle className="lifeform-head-ball" cx="120" cy="92" r="50" fill={`url(#${uid}-head)`} />
                <ellipse className="lifeform-cheek" cx="86" cy="112" rx="9" ry="5.5" />
                <ellipse className="lifeform-cheek" cx="154" cy="112" rx="9" ry="5.5" />
                <g className="lifeform-mark" transform="translate(120 64)" strokeWidth="1.5">
                  {[0, 60, 120].map(angle => <path key={angle} d="M0 -6V6" transform={`rotate(${angle})`} />)}
                </g>
                <g className="lifeform-gaze">
                  <g className="lifeform-eyes">
                    <g transform="translate(100 96)">
                      <g className="lifeform-eye">
                        <ellipse className="lifeform-eye-ball" rx="8" ry="11" />
                        <circle className="lifeform-eye-glint" cx="-2.6" cy="-4.2" r="3" />
                        <circle className="lifeform-eye-glint" cx="3" cy="4.4" r="1.4" opacity=".7" />
                      </g>
                    </g>
                    <g transform="translate(140 96)">
                      <g className="lifeform-eye">
                        <ellipse className="lifeform-eye-ball" rx="8" ry="11" />
                        <circle className="lifeform-eye-glint" cx="-2.6" cy="-4.2" r="3" />
                        <circle className="lifeform-eye-glint" cx="3" cy="4.4" r="1.4" opacity=".7" />
                      </g>
                    </g>
                  </g>
                  <path className="lifeform-lids" d="M91 97Q100 104 109 97M131 97Q140 104 149 97" />
                  <path className="lifeform-smile" d="M110 116Q120 125 130 116" />
                  <ellipse className="lifeform-mouth" cx="120" cy="119" rx="6.5" ry="6" />
                </g>
              </g>
            </g>
          </g>

          {activity === 'thinking' && (
            <g className="lifeform-think">
              <circle cx="178" cy="50" r="3.4" />
              <circle cx="192" cy="34" r="4.8" />
              <circle cx="209" cy="15" r="6.6" />
            </g>
          )}
          {activity === 'communicating' && (
            <g className="lifeform-bubble">
              <path d="M180 14H218A11 11 0 0 1 229 25V43A11 11 0 0 1 218 54H192L172 68L176 54A11 11 0 0 1 169 43V25A11 11 0 0 1 180 14Z" />
              <circle cx="188" cy="34" r="2.7" />
              <circle cx="199" cy="34" r="2.7" />
              <circle cx="210" cy="34" r="2.7" />
            </g>
          )}
          {activity === 'exploring' && (
            <g className="lifeform-sparkles">
              {SPARKLES.map(spark => (
                <g key={spark.id} transform={`translate(${spark.x} ${spark.y}) scale(${spark.size})`}>
                  <path
                    className="lifeform-spark"
                    style={{ animationDelay: `${spark.delay}s` }}
                    d="M0-1Q.2-.2 1 0Q.2.2 0 1Q-.2.2-1 0Q-.2-.2 0-1Z"
                  />
                </g>
              ))}
            </g>
          )}
          {sleeping && (
            <g className="lifeform-zzz">
              <text x="176" y="58">z</text>
              <text x="194" y="36">Z</text>
            </g>
          )}
        </svg>
      </div>
      {sleeping && <DreamScene />}
    </div>
  );
}
