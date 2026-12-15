'use client';

/**
 * The price step's scenes. Each stage of working out a price has its own
 * picture of what is happening: the tyre rack is scanned, the nearest van is
 * picked on the map, the quote prints, and the system finalises it. A
 * discount request weighs the customer's budget against the price. One card
 * changes scene as the stage moves on. Everything moves with CSS only and
 * stands still (in its finished state) for "reduce motion".
 */

import { useEffect, useState, type ReactNode } from 'react';
import { Box, Text } from '@chakra-ui/react';

const ORANGE = '#F97316';
const GREEN = '#22C55E';
const INK = '#09090B';

export type PriceAct = 'stock' | 'fitter' | 'price' | 'final' | 'discount';

/** Keyframes for the scenes, the stage bar, the timeline and the stamp. */
export function PriceSceneStyles() {
  return (
    <style>{`
      @keyframes tr-act-in { from { opacity: 0; transform: translateX(28px); } to { opacity: 1; transform: none; } }
      @keyframes tr-act-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateX(-28px); } }
      @keyframes tr-scan { 0% { transform: translateX(36px); opacity: 0; } 8% { opacity: 1; } 86% { opacity: 1; } 100% { transform: translateX(290px); opacity: 0; } }
      @keyframes tr-ring-in { from { opacity: 0; transform: scale(.7); } to { opacity: 1; transform: none; } }
      @keyframes tr-lift { from { transform: none; } to { transform: translateY(-5px); } }
      @keyframes tr-dim { from { opacity: 1; } to { opacity: .4; } }
      @keyframes tr-spin { to { transform: rotate(360deg); } }
      @keyframes tr-radar-ring { from { transform: scale(.4); opacity: .6; } to { transform: scale(2.6); opacity: 0; } }
      @keyframes tr-van-pick { from { fill: #52525B; } to { fill: ${ORANGE}; } }
      @keyframes tr-ping { from { transform: scale(.6); opacity: .9; } to { transform: scale(2.2); opacity: 0; } }
      @keyframes tr-route { from { stroke-dashoffset: 94; } to { stroke-dashoffset: 0; } }
      @keyframes tr-route-dot {
        0% { transform: translate(200px, 118px); opacity: 0; }
        10% { opacity: 1; }
        50% { transform: translate(200px, 70px); }
        88% { transform: translate(246px, 70px); opacity: 1; }
        100% { transform: translate(246px, 70px); opacity: 0; }
      }
      @keyframes tr-print { from { transform: translateY(132px); } to { transform: none; } }
      @keyframes tr-row-in { from { transform: scaleX(0); opacity: 0; } to { transform: none; opacity: 1; } }
      @keyframes tr-roll { from { transform: translateY(0); } to { transform: translateY(-170px); } }
      @keyframes tr-magnify {
        0%, 100% { transform: translate(-4px, -6px); }
        25% { transform: translate(34px, -2px); }
        50% { transform: translate(2px, 10px); }
        75% { transform: translate(32px, 42px); }
      }
      @keyframes tr-flow { 0% { transform: translateX(0); opacity: 0; } 15% { opacity: 1; } 85% { opacity: 1; } 100% { transform: translateX(60px); opacity: 0; } }
      @keyframes tr-halo { from { transform: scale(1); opacity: .55; } to { transform: scale(1.4); opacity: 0; } }
      @keyframes tr-typing { 0%, 60%, 100% { transform: none; opacity: .4; } 30% { transform: translateY(-3px); opacity: 1; } }
      @keyframes tr-seg-fill { from { transform: scaleX(0); } to { transform: scaleX(.94); } }
      @keyframes tr-seg-wait { from { transform: translateX(-100%); } to { transform: translateX(260%); } }
      @keyframes tr-tick-pop { 0% { transform: scale(.4); } 60% { transform: scale(1.2); } 100% { transform: scale(1); } }
      @keyframes tr-fill-down { from { transform: scaleY(0); } to { transform: scaleY(1); } }
      @keyframes tr-ring-shake {
        0%, 40%, 100% { transform: rotate(0); }
        5% { transform: rotate(-15deg); } 10% { transform: rotate(14deg); } 15% { transform: rotate(-12deg); }
        20% { transform: rotate(11deg); } 25% { transform: rotate(-7deg); } 30% { transform: rotate(6deg); } 35% { transform: rotate(-2deg); }
      }
      @keyframes tr-wave { 0%, 100% { opacity: 0; } 12%, 40% { opacity: 1; } 60% { opacity: 0; } }
      @keyframes tr-stamp {
        0% { opacity: 0; transform: scale(2.4) rotate(-16deg); }
        55% { opacity: 1; transform: scale(.94) rotate(-3deg); }
        75% { transform: scale(1.04) rotate(-5deg); }
        100% { opacity: 1; transform: scale(1) rotate(-4deg); }
      }
      @keyframes tr-ink { from { transform: scale(.9); opacity: .55; } to { transform: scale(1.35); opacity: 0; } }
      @keyframes tr-led { 0%, 100% { opacity: .22; } 30% { opacity: 1; } }
      @keyframes tr-core { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
      @keyframes tr-tilt { 0%, 100% { transform: rotate(-6deg); } 50% { transform: rotate(6deg); } }
      @keyframes tr-pan-l { 0%, 100% { transform: translateY(7.5px); } 50% { transform: translateY(-7.5px); } }
      @keyframes tr-pan-r { 0%, 100% { transform: translateY(-7.5px); } 50% { transform: translateY(7.5px); } }
      @keyframes tr-badge-beat { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.12); } }
      .tr-fill-box { transform-box: fill-box; transform-origin: center; }
      .tr-digits-still { display: none; }
      @media (prefers-reduced-motion: reduce) {
        .tr-act-leaving, .tr-digits-rolling { display: none; }
        .tr-digits-still { display: inline; }
      }
      .tr-fill-left { transform-box: fill-box; transform-origin: left center; }
    `}</style>
  );
}

/**
 * The scene card. A new act slides in while the last one slides out, so the
 * customer sees the work move on rather than a picture being swapped.
 */
export function PriceScene({ act }: { act: PriceAct }) {
  const [current, setCurrent] = useState(act);
  const [leaving, setLeaving] = useState<PriceAct | null>(null);
  if (act !== current) {
    setLeaving(current);
    setCurrent(act);
  }
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(null), 450);
    return () => clearTimeout(timer);
  }, [leaving]);

  return (
    <Box
      w="100%"
      position="relative"
      borderRadius="16px"
      overflow="hidden"
      bg="linear-gradient(180deg, #111113 0%, #161618 100%)"
      border="1px solid #27272A"
      className="tr-anim"
      aria-hidden="true"
      minH="130px"
      style={{ aspectRatio: '320 / 150' }}
    >
      {/* Keyed by act, so a scene keeps running while it slides out. */}
      {(leaving && leaving !== current ? [leaving, current] : [current]).map((layer) => (
        <Box
          key={layer}
          position="absolute"
          inset={0}
          className={layer === current ? undefined : 'tr-act-leaving'}
          style={{
            animation: layer === current
              ? 'tr-act-in .45s .08s cubic-bezier(.2,.8,.2,1) both'
              : 'tr-act-out .42s cubic-bezier(.4,0,.2,1) both',
          }}
        >
          <Act act={layer} />
        </Box>
      ))}
    </Box>
  );
}

function Act({ act }: { act: PriceAct }) {
  return (
    <svg width="100%" height="100%" viewBox="0 0 320 150" preserveAspectRatio="xMidYMid meet">
      {act === 'stock' ? <StockAct />
        : act === 'fitter' ? <FitterAct />
        : act === 'price' ? <QuoteAct />
        : act === 'final' ? <FinalAct />
        : <DiscountAct />}
    </svg>
  );
}

/** A tyre seen from the side: tread, sidewall, rim. */
function Tyre({ spin = false }: { spin?: boolean }) {
  return (
    <>
      <circle r="22" fill="#1F1F23" stroke="#3A3A41" strokeWidth="2" />
      <circle
        r="19"
        fill="none"
        stroke="#4A4A52"
        strokeWidth="5"
        strokeDasharray="2.6 2.4"
        className="tr-fill-box"
        style={spin ? { animation: 'tr-spin 2.4s 1.1s linear infinite' } : undefined}
      />
      <circle r="12.5" fill="#141417" stroke="#3A3A41" strokeWidth="1" />
      <circle r="8" fill="#52525B" />
      <circle r="2.6" fill="#18181B" />
    </>
  );
}

/**
 * Stage 1: a scanner sweeps the tyre rack and picks out a tyre of the
 * customer's size. No green tick: the answer is not known yet.
 */
function StockAct() {
  const rack = [64, 112, 160, 208, 256];
  const match = 160;
  return (
    <g>
      <defs>
        <linearGradient id="tr-scan-glow" x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor={ORANGE} stopOpacity="0" />
          <stop offset=".5" stopColor={ORANGE} stopOpacity=".28" />
          <stop offset="1" stopColor={ORANGE} stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* rack */}
      <rect x="20" y="24" width="6" height="100" rx="1.5" fill="#232327" />
      <rect x="294" y="24" width="6" height="100" rx="1.5" fill="#232327" />
      <rect x="20" y="24" width="280" height="4" rx="1.5" fill="#26262B" />
      <rect x="20" y="103" width="280" height="6" rx="1.5" fill="#2A2A2F" />
      <rect x="14" y="124" width="292" height="3" rx="1.5" fill="#1C1C1F" />
      {rack.map((cx) => (
        <g key={cx} transform={`translate(${cx} 81)`}>
          {cx === match ? (
            <g style={{ animation: 'tr-lift .45s .66s cubic-bezier(.2,.8,.2,1) both' }}>
              <circle r="26.5" fill="none" stroke={ORANGE} strokeWidth="2.5" className="tr-fill-box" style={{ animation: 'tr-ring-in .4s .64s cubic-bezier(.2,.8,.2,1) both' }} />
              <Tyre spin />
            </g>
          ) : (
            <g style={{ animation: 'tr-dim .4s .9s ease-out both' }}>
              <Tyre />
            </g>
          )}
        </g>
      ))}
      {/* scanner */}
      <g style={{ opacity: 0, animation: 'tr-scan 1.15s .1s cubic-bezier(.45,.05,.4,1) both' }}>
        <rect x="-16" y="30" width="32" height="73" fill="url(#tr-scan-glow)" />
        <rect x="-1" y="30" width="2" height="73" fill={ORANGE} />
        <rect x="-7" y="26" width="14" height="5" rx="2" fill={ORANGE} />
      </g>
    </g>
  );
}

/** A small van seen from above, for the map. */
function MapVan({ x, y, picked = false }: { x: number; y: number; picked?: boolean }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      {picked ? (
        <circle r="9" fill="none" stroke={ORANGE} strokeWidth="2" className="tr-fill-box" style={{ opacity: 0, animation: 'tr-ping 1s .5s ease-out 2' }} />
      ) : null}
      <rect
        x="-7.5"
        y="-4.5"
        width="15"
        height="9"
        rx="2.2"
        fill={picked ? ORANGE : '#52525B'}
        style={picked ? { animation: 'tr-van-pick .3s .5s ease-out both' } : undefined}
      />
      <rect x="3" y="-3.2" width="3" height="6.4" rx="1" fill="#18181B" opacity=".75" />
    </g>
  );
}

/** Stage 2: a radar sweeps out from the customer's pin and picks the nearest van. */
function FitterAct() {
  return (
    <g>
      <defs>
        <linearGradient id="tr-sweep" x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor={ORANGE} stopOpacity=".38" />
          <stop offset="1" stopColor={ORANGE} stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* blocks and streets */}
      <g fill="#1B1B1F">
        <rect x="0" y="0" width="74" height="64" /><rect x="86" y="0" width="108" height="64" /><rect x="206" y="0" width="114" height="64" />
        <rect x="0" y="76" width="74" height="36" /><rect x="86" y="76" width="108" height="36" /><rect x="206" y="76" width="114" height="36" />
        <rect x="0" y="124" width="74" height="26" /><rect x="86" y="124" width="108" height="26" /><rect x="206" y="124" width="114" height="26" />
      </g>
      <g stroke="#34343A" strokeWidth="1" strokeDasharray="5 6">
        <line x1="0" y1="70" x2="320" y2="70" /><line x1="0" y1="118" x2="320" y2="118" />
        <line x1="80" y1="0" x2="80" y2="150" /><line x1="200" y1="0" x2="200" y2="150" />
      </g>
      {/* radar from the customer */}
      <g transform="translate(252 70)">
        {[0, 0.66, 1.33].map((delay) => (
          <circle key={delay} r="18" fill="none" stroke={ORANGE} strokeWidth="1.5" className="tr-fill-box" style={{ animation: `tr-radar-ring 2s ${delay}s ease-out infinite` }} />
        ))}
        <g style={{ animation: 'tr-spin 2.2s linear infinite', transformOrigin: '0 0' }}>
          <path d="M0 0 L92 -30 A97 97 0 0 1 92 30 Z" fill="url(#tr-sweep)" />
        </g>
      </g>
      {/* vans around town; the nearest one is picked */}
      <MapVan x={40} y={118} />
      <MapVan x={128} y={70} />
      <MapVan x={300} y={118} />
      <MapVan x={200} y={118} picked />
      {/* the route to the customer */}
      <path
        d="M200 118 V70 H246"
        fill="none"
        stroke={ORANGE}
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray="94"
        className="tr-draw-path"
        style={{ animation: 'tr-route .6s .72s cubic-bezier(.65,0,.35,1) both' }}
      />
      <g style={{ opacity: 0, animation: 'tr-route-dot 1.5s 1.3s ease-in-out infinite' }}>
        <circle r="7" fill={ORANGE} opacity=".25" />
        <circle r="3.5" fill="#FDBA74" />
      </g>
      {/* the customer */}
      <ellipse cx="252" cy="72" rx="9" ry="2.6" fill="#000" opacity=".55" />
      <g transform="translate(241 41)">
        <path d="M11 0C4.9 0 0 4.85 0 10.85 0 18.75 11 29 11 29s11-10.25 11-18.15C22 4.85 17.1 0 11 0Z" fill={ORANGE} />
        <circle cx="11" cy="10.5" r="4.2" fill={INK} />
      </g>
    </g>
  );
}

/** The quote slip: brand header, lines, and a total. */
function Receipt({ total }: { total: 'rolling' | 'hidden' }) {
  const rows = [46, 38, 52];
  // A torn edge along the bottom, from right to left.
  const teeth = Array.from({ length: 10 }, () => 'l-5 6 l-5 -6').join(' ');
  return (
    <g>
      <path d={`M0 4 Q0 0 4 0 H96 Q100 0 100 4 V114 ${teeth} Z`} fill="#F4F4F5" />
      <path d="M0 4 Q0 0 4 0 H96 Q100 0 100 4 V8 H0 Z" fill={ORANGE} />
      <text x="50" y="20" textAnchor="middle" fill={INK} style={{ fontSize: '7px', fontWeight: 800, fontFamily: 'system-ui, sans-serif', letterSpacing: '.4px' }}>
        TYRE RESCUE
      </text>
      {rows.map((width, index) => (
        <g key={width} className="tr-fill-left" style={total === 'rolling' ? { animation: `tr-row-in .3s ${0.5 + index * 0.15}s ease-out both` } : undefined}>
          <rect x="10" y={30 + index * 12} width={width} height="4" rx="2" fill="#A1A1AA" />
          <rect x="72" y={30 + index * 12} width="18" height="4" rx="2" fill="#71717A" />
        </g>
      ))}
      <line x1="10" y1="70" x2="90" y2="70" stroke="#D4D4D8" strokeWidth="1.2" strokeDasharray="3 3" />
      <text x="10" y="88" fill="#52525B" style={{ fontSize: '7.5px', fontWeight: 700, fontFamily: 'system-ui, sans-serif' }}>Total</text>
      {total === 'rolling' ? <RollingTotal /> : <HiddenTotal />}
    </g>
  );
}

const DIGIT_H = 17;

/**
 * "£" and digits spinning like a meter while the price is worked out. Grey and
 * quick, so no passing number reads as the customer's price.
 */
function RollingTotal() {
  const columns = [
    { x: 51, seconds: 0.9, offset: -0.2 },
    { x: 59, seconds: 0.62, offset: -0.45 },
    { x: 67, seconds: 0.48, offset: -0.1 },
    { x: 78, seconds: 0.4, offset: -0.3 },
    { x: 86, seconds: 0.34, offset: -0.05 },
  ];
  const font = { fontSize: '15px', fontWeight: 800, fontFamily: 'system-ui, sans-serif' };
  return (
    <g>
      <defs>
        <clipPath id="tr-total-window"><rect x="40" y="75" width="56" height={DIGIT_H} /></clipPath>
      </defs>
      <text x="42" y="88" fill={INK} style={font}>£</text>
      {/* Standing still ("reduce motion"), digits would read as a price: dots instead. */}
      <g className="tr-digits-still">
        {[55, 63, 71, 82, 90].map((cx) => <circle key={cx} cx={cx} cy="83" r="2.2" fill="#A1A1AA" />)}
      </g>
      <g className="tr-digits-rolling">
      <text x="74" y="88" fill={INK} style={font}>.</text>
      <g clipPath="url(#tr-total-window)">
        {columns.map((column) => (
          <g key={column.x} style={{ animation: `tr-roll ${column.seconds * 1.3}s ${column.offset}s steps(10) infinite` }}>
            {Array.from({ length: 11 }, (_, digit) => (
              <text key={digit} x={column.x} y={88 + digit * DIGIT_H} fill="#A1A1AA" style={font}>{digit % 10}</text>
            ))}
          </g>
        ))}
      </g>
      </g>
    </g>
  );
}

/** The total the customer cannot see yet: it is being finalised. */
function HiddenTotal() {
  return (
    <g>
      <rect x="40" y="76" width="52" height="16" rx="4" fill="rgba(249,115,22,.16)" />
      <text x="44" y="88" fill={INK} style={{ fontSize: '13px', fontWeight: 800, fontFamily: 'system-ui, sans-serif' }}>£</text>
      {[56, 63, 70, 80, 87].map((cx) => <circle key={cx} cx={cx} cy="84" r="2.2" fill="#52525B" />)}
      <circle cx="75" cy="88" r="1.2" fill="#52525B" />
    </g>
  );
}

/** Stage 3: the quote prints and its total spins. */
function QuoteAct() {
  return (
    <g>
      <g transform="translate(110 10)">
        <g style={{ animation: 'tr-print .6s cubic-bezier(.2,.8,.2,1) both' }}>
          <Receipt total="rolling" />
        </g>
      </g>
      {/* the slot it prints from */}
      <rect x="96" y="132" width="128" height="8" rx="4" fill="#232327" />
      <rect x="104" y="134" width="112" height="3" rx="1.5" fill="#0A0A0B" />
    </g>
  );
}

/**
 * While the price is finalised: a magnifier reads the quote over and its
 * figures stream into a processor whose lights work through them. Loops until
 * the price arrives.
 */
function FinalAct() {
  const pins = [-15, -5, 5, 15];
  return (
    <g>
      <g transform="translate(40 12)">
        <Receipt total="hidden" />
      </g>
      {/* magnifier reading the quote */}
      <g transform="translate(78 54)">
        <g style={{ animation: 'tr-magnify 4s ease-in-out infinite' }}>
          <circle r="12" fill="rgba(250,250,250,.1)" stroke="#E4E4E7" strokeWidth="3" />
          <line x1="8.5" y1="8.5" x2="17" y2="17" stroke="#E4E4E7" strokeWidth="4.5" strokeLinecap="round" />
        </g>
      </g>
      {/* the figures streaming in */}
      <line x1="150" y1="64" x2="206" y2="64" stroke="#3F3F46" strokeWidth="2" strokeDasharray="3 4" />
      {[0, 0.45, 0.9].map((delay) => (
        <circle key={delay} cx="148" cy="64" r="2.6" fill={ORANGE} style={{ opacity: 0, animation: `tr-flow 1.35s ${delay}s linear infinite` }} />
      ))}
      {/* the processor */}
      <g transform="translate(240 64)">
        <rect x="-27" y="-27" width="54" height="54" rx="11" fill="none" stroke={ORANGE} strokeWidth="2" className="tr-fill-box" style={{ animation: 'tr-halo 2s ease-out infinite' }} />
        {pins.map((offset) => (
          <g key={offset} stroke="#52525B" strokeWidth="2.6" strokeLinecap="round">
            <line x1={offset} y1="-27" x2={offset} y2="-34" />
            <line x1={offset} y1="27" x2={offset} y2="34" />
            <line x1="-27" y1={offset} x2="-34" y2={offset} />
            <line x1="27" y1={offset} x2="34" y2={offset} />
          </g>
        ))}
        <rect x="-27" y="-27" width="54" height="54" rx="11" fill="#18181B" stroke={ORANGE} strokeWidth="2" />
        <rect x="-16" y="-16" width="32" height="32" rx="6" fill="#232327" />
        <rect x="-7" y="-7" width="14" height="14" rx="3" fill={ORANGE} style={{ animation: 'tr-core 1.6s ease-in-out infinite' }} />
        <g style={{ animation: 'tr-spin 1.1s linear infinite', transformOrigin: '0 0' }}>
          <circle r="12" fill="none" stroke="#FDBA74" strokeWidth="2.4" strokeLinecap="round" strokeDasharray="16 60" />
        </g>
      </g>
      {/* its lights working through the figures */}
      <g transform="translate(240 112)">
        {[-12, 0, 12].map((cx, index) => (
          <circle key={cx} cx={cx} r="3" fill={GREEN} style={{ animation: `tr-led 1.2s ${index * 0.2}s ease-in-out infinite` }} />
        ))}
      </g>
    </g>
  );
}

/** A small "%" badge, beating. */
function PercentBadge() {
  return (
    <g transform="translate(160 18)">
      <g className="tr-fill-box" style={{ animation: 'tr-badge-beat 1.3s ease-in-out infinite' }}>
        <circle r="12" fill="rgba(249,115,22,.16)" stroke={ORANGE} strokeWidth="2" />
        <text y="4.5" textAnchor="middle" fill={ORANGE} style={{ fontSize: '13px', fontWeight: 800, fontFamily: 'system-ui, sans-serif' }}>%</text>
      </g>
    </g>
  );
}

/** One pan of the scales, hanging from the beam's end, with what it carries. */
function Pan({ x, animation, label, children }: { x: number; animation: string; label: string; children: ReactNode }) {
  return (
    <g transform={`translate(${x} 48)`}>
      <g style={{ animation }}>
        <line x1="0" y1="0" x2="-20" y2="40" stroke="#52525B" strokeWidth="1.6" />
        <line x1="0" y1="0" x2="20" y2="40" stroke="#52525B" strokeWidth="1.6" />
        {children}
        <path d="M-27 40 H27 Q23 52 0 52 Q-23 52 -27 40 Z" fill="#27272A" stroke="#3F3F46" strokeWidth="1.5" />
      </g>
      {/* The label stays put while the pan moves. */}
      <text y="76" textAnchor="middle" fill="#A1A1AA" style={{ fontSize: '8.5px', fontWeight: 700, fontFamily: 'system-ui, sans-serif' }}>{label}</text>
    </g>
  );
}

/**
 * A discount request: scales weigh the customer's budget (coins) against the
 * price (a tag), tipping one way and the other until the answer comes.
 */
function DiscountAct() {
  const swing = '2.6s ease-in-out infinite';
  return (
    <g>
      {/* stand */}
      <rect x="130" y="128" width="60" height="7" rx="3.5" fill="#27272A" />
      <rect x="157.5" y="48" width="5" height="82" rx="2" fill="#3F3F46" />
      {/* beam */}
      <g transform="translate(160 48)">
        <g style={{ animation: `tr-tilt ${swing}`, transformOrigin: '0 0' }}>
          <rect x="-74" y="-2.5" width="148" height="5" rx="2.5" fill="#A1A1AA" />
          <circle cx="-72" r="3" fill="#71717A" />
          <circle cx="72" r="3" fill="#71717A" />
        </g>
        <circle r="5.5" fill={ORANGE} />
      </g>
      <Pan x={88} animation={`tr-pan-l ${swing}`} label="Your budget">
        {[34, 28, 22].map((y) => (
          <g key={y}>
            <rect x="-11" y={y} width="22" height="6" rx="3" fill="#C2410C" />
            <rect x="-11" y={y - 1.5} width="22" height="6" rx="3" fill={ORANGE} />
          </g>
        ))}
      </Pan>
      <Pan x={232} animation={`tr-pan-r ${swing}`} label="Price">
        <path d="M-14 22 H6 L14 30.5 L6 39 H-14 Z" fill="#F4F4F5" />
        <circle cx="7" cy="30.5" r="2" fill="#27272A" />
        <text x="-9" y="34.5" fill={INK} style={{ fontSize: '11px', fontWeight: 800, fontFamily: 'system-ui, sans-serif' }}>£</text>
      </Pan>
      <PercentBadge />
    </g>
  );
}

/**
 * The stages as a segmented bar: green when done, orange filling for the one
 * in hand. `waiting`: the stage in hand has no set length (the price is
 * being finalised), so it shimmers instead of pretending to fill.
 */
export function StageProgress({ total, done, waiting, stepMs }: { total: number; done: number; waiting: boolean; stepMs: number }) {
  return (
    <Box display="flex" gap="6px" w="100%" className="tr-anim" aria-hidden="true">
      {Array.from({ length: total }, (_, index) => {
        const finished = index < done;
        const active = index === done;
        return (
          <Box key={index} flex="1" h="6px" borderRadius="999px" bg="#27272A" overflow="hidden" position="relative">
            {finished ? (
              <Box position="absolute" inset={0} bg={GREEN} style={{ transition: 'background .3s' }} />
            ) : active && waiting ? (
              <Box position="absolute" top={0} bottom={0} w="40%" bg={`linear-gradient(90deg, rgba(249,115,22,0), ${ORANGE}, rgba(249,115,22,0))`} style={{ animation: 'tr-seg-wait 1.5s ease-in-out infinite' }} />
            ) : active ? (
              <Box key={`fill-${done}`} position="absolute" inset={0} bg={`linear-gradient(90deg, ${ORANGE}, #FB923C)`} style={{ transformOrigin: 'left', animation: `tr-seg-fill ${stepMs}ms cubic-bezier(.3,.6,.3,1) both` }} />
            ) : null}
          </Box>
        );
      })}
    </Box>
  );
}

export interface TimelineStep {
  /** While the step is in hand. */
  active: string;
  /** Once it is done. */
  done: string;
}

/** The steps as a timeline: ticked when done, a spinning ring for the one in hand. */
export function StepTimeline({ steps, done }: { steps: TimelineStep[]; done: number }) {
  return (
    <Box w="100%" role="list" aria-label="Your price" className="tr-anim">
      {steps.map((step, index) => {
        const finished = index < done;
        const active = index === done;
        const last = index === steps.length - 1;
        return (
          <Box
            key={step.active}
            role="listitem"
            display="flex"
            gap={3}
            alignItems="stretch"
            style={{ animation: 'tr-step-in .35s ease-out both' }}
          >
            <Box display="flex" flexDirection="column" alignItems="center" w="24px" flexShrink={0}>
              <Box
                key={finished ? 'done' : active ? 'active' : 'todo'}
                w="24px"
                h="24px"
                borderRadius="full"
                display="flex"
                alignItems="center"
                justifyContent="center"
                position="relative"
                bg={finished ? GREEN : 'transparent'}
                border={finished ? 'none' : `2px solid ${active ? 'rgba(249,115,22,.25)' : '#3F3F46'}`}
                style={finished ? { animation: 'tr-tick-pop .4s cubic-bezier(.2,.9,.3,1.3) both' } : undefined}
              >
                {finished ? (
                  <Box w="6px" h="11px" borderRight="2.5px solid #09090B" borderBottom="2.5px solid #09090B" transform="rotate(45deg)" mt="-2px" />
                ) : active ? (
                  <Box
                    position="absolute"
                    inset="-2px"
                    borderRadius="full"
                    border="2px solid transparent"
                    borderTopColor={ORANGE}
                    borderRightColor={ORANGE}
                    style={{ animation: 'tr-spin .8s linear infinite' }}
                  />
                ) : null}
              </Box>
              {last ? null : (
                <Box flex="1" w="2px" minH="14px" my="3px" bg="#27272A" borderRadius="999px" overflow="hidden">
                  {finished ? <Box h="100%" bg={GREEN} style={{ transformOrigin: 'top', animation: 'tr-fill-down .35s .15s ease-out both' }} /> : null}
                </Box>
              )}
            </Box>
            <Text
              pt="2px"
              pb={last ? 0 : 3}
              color={finished || active ? '#FAFAFA' : '#71717A'}
              fontSize="sm"
              fontWeight={active ? '600' : '500'}
              textAlign="left"
            >
              {finished ? step.done : step.active}{active ? '…' : ''}
              <span className="sr-only">{finished ? ' (done)' : active ? ' (in progress)' : ''}</span>
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}

/** A phone ringing: we will call the customer. */
export function CallingScene() {
  return (
    <Box w="160px" h="120px" className="tr-anim" aria-hidden="true">
      <svg width="160" height="120" viewBox="0 0 160 120">
        <g transform="translate(80 60)">
          <circle r="34" fill="none" stroke={ORANGE} strokeWidth="2" className="tr-fill-box" style={{ animation: 'tr-halo 1.6s ease-out infinite' }} />
          <circle r="34" fill={ORANGE} />
          <g style={{ animation: 'tr-ring-shake 1.6s ease-in-out infinite', transformOrigin: '0 0' }}>
            <g transform="translate(-18 -18) scale(1.5)">
              <path
                d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"
                fill={INK}
              />
            </g>
          </g>
        </g>
        {[
          { d: 'M120 44 A22 22 0 0 1 120 76', delay: 0 },
          { d: 'M130 34 A34 34 0 0 1 130 86', delay: 0.18 },
          { d: 'M40 44 A22 22 0 0 0 40 76', delay: 0 },
          { d: 'M30 34 A34 34 0 0 0 30 86', delay: 0.18 },
        ].map((wave) => (
          <path key={wave.d} d={wave.d} fill="none" stroke={ORANGE} strokeWidth="3" strokeLinecap="round" style={{ opacity: 0, animation: `tr-wave 1.6s ${wave.delay}s ease-out infinite` }} />
        ))}
      </svg>
    </Box>
  );
}

/** "Price confirmed" (or `label`), stamped on the price as it arrives. */
export function ConfirmedStamp({ label = 'Price confirmed' }: { label?: string }) {
  return (
    <Box position="relative" display="inline-flex" className="tr-anim">
      <Box
        position="absolute"
        inset="-6px"
        borderRadius="14px"
        border={`2px solid ${GREEN}`}
        style={{ opacity: 0, animation: 'tr-ink .6s .32s ease-out both' }}
        aria-hidden="true"
      />
      <Box
        display="inline-flex"
        alignItems="center"
        gap={2}
        px={3}
        py="6px"
        borderRadius="10px"
        border={`2.5px solid ${GREEN}`}
        bg="rgba(34,197,94,.1)"
        color={GREEN}
        style={{ transform: 'rotate(-4deg)', animation: 'tr-stamp .5s cubic-bezier(.2,.8,.3,1) both' }}
      >
        <Box
          aria-hidden="true"
          w="18px"
          h="18px"
          borderRadius="full"
          bg={GREEN}
          display="flex"
          alignItems="center"
          justifyContent="center"
          flexShrink={0}
        >
          <Box w="5px" h="9px" borderRight="2px solid #09090B" borderBottom="2px solid #09090B" transform="rotate(45deg)" mt="-2px" />
        </Box>
        <Text fontSize="sm" fontWeight="800">{label}</Text>
      </Box>
    </Box>
  );
}
