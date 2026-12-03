import { memo, useId } from "react";
import "./run-artwork.css";

const PAPER = "#fff1cf";
const ORANGE = "#ff6635";
const TANGERINE = "#ff8b4f";
const INK = "#182466";
const RADIUS = 99;
const LANE = 9;
const LANE_COUNT = 6;

const PRINTS = {
  steady: { straight: 106, matrix: "matrix(1.14 -.50 .49 .79 326 177)", rise: 22 },
  intervals: { straight: 88, matrix: "matrix(1.05 -.70 .57 .75 331 176)", rise: 24 },
  progression: { straight: 112, matrix: "matrix(1.00 -.64 .68 .75 336 181)", rise: 22 },
};
type PrintKey = keyof typeof PRINTS;

// Each radius shares the same two semicircle centers. Lane widths therefore
// stay constant through the bends before the plane is projected into the scene.
function oval(r: number, straight: number) {
  return `M ${-straight} ${-r} H ${straight} a ${r} ${r} 0 0 1 0 ${2 * r} H ${-straight} a ${r} ${r} 0 0 1 0 ${-2 * r} Z`;
}

function trackPoint(r: number, straight: number, progress: number) {
  const line = 2 * straight;
  const bend = Math.PI * r;
  let distance = ((progress % 1 + 1) % 1) * (2 * line + 2 * bend);
  if (distance < line) return [-straight + distance, -r, 0];
  distance -= line;
  if (distance < bend) {
    const theta = distance / r;
    return [straight + r * Math.sin(theta), -r * Math.cos(theta), theta * 180 / Math.PI];
  }
  distance -= bend;
  if (distance < line) return [straight - distance, r, 180];
  const theta = (distance - line) / r;
  return [-straight - r * Math.sin(theta), r * Math.cos(theta), 180 + theta * 180 / Math.PI];
}

// The little runners are seen from overhead. Bent limbs and a separate shadow
// keep their direction legible even when the artwork is cropped on a phone.
function Runner({ lane, straight, progress, kit }: {
  lane: number; straight: number; progress: number; kit: string;
}) {
  const [x, y, angle] = trackPoint(RADIUS - (lane + 0.5) * LANE, straight, progress);
  return (
    <g transform={`translate(${x} ${y}) rotate(${angle})`}>
      <ellipse cx="-2.5" cy="2.4" rx="10" ry="2.6" fill={INK} opacity=".31" />
      <g strokeLinecap="round" strokeLinejoin="round" fill="none">
        <path d="m-2 -1 -4 -1 -3 2 m7 1 -3 1 2 2 2 1" stroke={INK} strokeWidth="2.1" />
        <path d="m1 -1 -2 -2 3 -1 m-1 6 2 1 2 -2" stroke={PAPER} strokeWidth="1.5" />
        <path d="M-2 0 2 0" stroke={kit} strokeWidth="5" />
      </g>
      <circle cx="4.4" cy="-.2" r="2.05" fill={INK} />
    </g>
  );
}

function Course({ variant, progress, uid }: { variant: PrintKey; progress: number; uid: string }) {
  const { straight, matrix, rise } = PRINTS[variant];
  const inner = RADIUS - LANE * LANE_COUNT;
  const tierLift = variant === "progression" ? [0, -6, -12] : [0, 0, 0];

  return (
    <>
      <defs>
        <path id={`${uid}-ring`} fillRule="evenodd"
          d={oval(RADIUS, straight) + " " + oval(inner, straight)} />
        <pattern id={`${uid}-screen`} patternUnits="userSpaceOnUse" width="4" height="4">
          <circle cx="1" cy="1" r=".9" fill="#121574" />
        </pattern>
        <pattern id={`${uid}-wall`} patternUnits="userSpaceOnUse" width="5" height="5">
          <path d="M0 5 5 0" stroke="#eb775c" strokeWidth="1.1" />
        </pattern>
      </defs>

      {/* Offset screen-printed shadow and hairline survey marks. */}
      <g transform="translate(6 39)">
        <g transform={matrix}>
          <use href={`#${uid}-ring`} fill={`url(#${uid}-screen)`} />
        </g>
      </g>
      <g transform={matrix} fill="none" stroke={PAPER} strokeWidth="1" opacity=".4">
        <path d={`M -286 -111 H -149 m 14 0 h 13 M 98 -132 h 95 m 9 0 h 27 M -231 126 h 86`} />
        {[[-198, -78], [216, 80], [144, -128]].map(([x, y]) => (
          <path key={x} d={`M ${x - 4} ${y} h 8 m -4 -4 v 8`} />
        ))}
      </g>

      {/* Stack silhouettes parallel to the ground to expose the vertical fascia. */}
      {Array.from({ length: Math.ceil(rise / 2) }, (_, index) => rise - index * 2).map((y) => (
        <g key={y} transform={`translate(0 ${y})`}>
          <use transform={matrix} href={`#${uid}-ring`} fill={y > rise - 4 ? "#14215f" : "#9a3f47"} />
        </g>
      ))}
      <g transform={`translate(0 ${rise - 3})`}>
        <use transform={matrix} href={`#${uid}-ring`} fill={`url(#${uid}-wall)`} />
      </g>

      {[0, 1, 2].map((tier) => {
        const outerRadius = RADIUS - tier * 2 * LANE;
        const radius = outerRadius - LANE;
        const band = oval(radius, straight);
        const lift = tierLift[tier];
        const surface = variant === "progression"
          ? [ORANGE, TANGERINE, PAPER][tier]
          : variant === "intervals" ? TANGERINE : ORANGE;
        const divider = surface === PAPER ? ORANGE : PAPER;
        return (
          <g key={tier} transform={`translate(0 ${lift})`}>
            <g transform={matrix}>
              {lift !== 0 && <path d={band} fill="none" stroke={INK} strokeWidth={2 * LANE + 4} />}
              <path d={band} fill="none" stroke={surface} strokeWidth={2 * LANE + 0.6} />
              {variant === "intervals" && (
                <path d={band} fill="none" stroke={tier === 1 ? PAPER : ORANGE}
                  strokeWidth={2 * LANE} pathLength="100" strokeDasharray="13 12" strokeDashoffset={tier * 0.6} />
              )}
              <g fill="none" stroke={divider} strokeWidth="1.35">
                <path d={oval(outerRadius, straight)} />
                <path d={band} />
                {tier === 2 && <path d={oval(inner, straight)} />}
              </g>
              {/* Start boxes and staggered lane marks on opposite straights. */}
              {[0, 1].map((lane) => {
                const laneIndex = tier * 2 + lane;
                const y = outerRadius - lane * LANE;
                const x = 41 + laneIndex * 2.8;
                return (
                  <g key={lane} fill={divider}>
                    <path d={`M ${x} ${y} v ${-LANE} h 2.4 v ${LANE} Z M ${x + 5} ${y} v ${-LANE} h 1 v ${LANE} Z`} />
                    <path d={`M ${-84 + laneIndex * 4.4} ${-y + 1.5} h 4 v ${LANE - 3} h -4 Z`} />
                  </g>
                );
              })}
              {tier === 0 && <Runner lane={0} straight={straight} progress={0.57 + progress} kit={PAPER} />}
              {tier === 1 && <Runner lane={2} straight={straight} progress={0.62 + progress} kit="#2432a5" />}
              {tier === 2 && <Runner lane={4} straight={straight} progress={0.69 + progress} kit="#24295d" />}
            </g>
          </g>
        );
      })}
    </>
  );
}

export const RunArtwork = memo(function RunArtwork({
  presetId,
  progress,
}: { presetId: string; progress: number }) {
  const uid = useId().replace(/:/g, "");
  const variant = presetId === "intervals" || presetId === "progression" ? presetId : "steady";
  const fraction = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  return (
    <div className="run-artwork" aria-hidden="true">
      <svg viewBox="0 0 620 385" preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false">
        <Course variant={variant} progress={fraction} uid={uid} />
      </svg>
    </div>
  );
});
