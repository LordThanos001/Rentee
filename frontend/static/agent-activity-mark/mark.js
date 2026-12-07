export const LOGO_MARK_OUTLINE =
  'M0.748 13L6.31 0.4H9.82L15.4 13H11.692L7.336 2.146H8.74L4.384 13H0.748Z';
export const LOGO_MARK_CROSSBAR = 'M3.79 10.552L4.708 7.924H10.864L11.782 10.552H3.79Z';

/** Create the Agentplace activity mark. Set data-animated only while work is active and visible. */
export function createAgentActivityMark() {
  const mark = document.createElement('span');
  mark.setAttribute('aria-hidden', 'true');
  const shadow = mark.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { display: inline-flex; width: 24px; height: 24px; flex: none; }
      svg { width: 100%; height: 100%; overflow: visible; }
      :host([data-animated]) .left {
        animation: activity-left 2.4s cubic-bezier(0.16, 1, 0.3, 1) infinite;
      }
      :host([data-animated]) .right {
        animation: activity-right 2.4s cubic-bezier(0.16, 1, 0.3, 1) infinite;
      }
      :host([data-animated]) .crossbar {
        animation: activity-crossbar 2.4s cubic-bezier(0.16, 1, 0.3, 1) infinite;
      }
      @keyframes activity-left {
        0%, 44%, 62%, 100% { transform: translate(0, 0); }
        20% { transform: translate(-1.5px, 1.5px); }
      }
      @keyframes activity-right {
        0%, 44%, 62%, 100% { transform: translate(0, 0); }
        20% { transform: translate(1.5px, -1.5px); }
      }
      @keyframes activity-crossbar {
        0%, 62%, 100% { transform: translateY(0); opacity: 1; }
        20%, 44% { transform: translateY(3px); opacity: 0.1; }
      }
      @media (prefers-reduced-motion: reduce) {
        :host([data-animated]) .left,
        :host([data-animated]) .right,
        :host([data-animated]) .crossbar { animation: none; }
      }
    </style>
    <svg aria-hidden="true" viewBox="-2 -2 20 18" fill="currentColor">
      <defs>
        <clipPath id="activity-left"><rect x="0" y="0" width="8" height="14" /></clipPath>
        <clipPath id="activity-right"><rect x="8" y="0" width="8" height="14" /></clipPath>
      </defs>
      <path d="${LOGO_MARK_OUTLINE}${LOGO_MARK_CROSSBAR}" opacity="0.12" />
      <g class="left"><path d="${LOGO_MARK_OUTLINE}" clip-path="url(#activity-left)" /></g>
      <g class="right"><path d="${LOGO_MARK_OUTLINE}" clip-path="url(#activity-right)" /></g>
      <path class="crossbar" d="${LOGO_MARK_CROSSBAR}" />
    </svg>
  `;
  return mark;
}
