'use client';

/**
 * The location link's progress bar and its animations. Everything moves with
 * CSS only and stands still for "reduce motion".
 */

import { Box, Text } from '@chakra-ui/react';

const ORANGE = '#F97316';
const GREEN = '#22C55E';
const GREY = '#3F3F46';

export type JourneyStage = 'location' | 'size' | 'price' | 'pay' | 'done';

const STAGES: Array<{ key: JourneyStage; label: string; icon: string }> = [
  { key: 'location', label: 'Location', icon: '📍' },
  { key: 'size', label: 'Tyre size', icon: '🛞' },
  { key: 'price', label: 'Price', icon: '💷' },
  { key: 'pay', label: 'Payment', icon: '💳' },
  { key: 'done', label: 'Booked', icon: '✅' },
];

/** Keyframes shared by the page, its steps and the price step. */
export function JourneyStyles() {
  return (
    <style>{`
      @keyframes tr-stage-in { from { opacity: 0; transform: translateY(10px) scale(.98); } to { opacity: 1; transform: none; } }
      @keyframes tr-fade-in { from { opacity: 0; } to { opacity: 1; } }
      @keyframes tr-node-pulse { 0% { box-shadow: 0 0 0 0 rgba(249,115,22,.55); } 70% { box-shadow: 0 0 0 10px rgba(249,115,22,0); } 100% { box-shadow: 0 0 0 0 rgba(249,115,22,0); } }
      @keyframes tr-node-pop { 0% { transform: scale(.6); } 60% { transform: scale(1.15); } 100% { transform: scale(1); } }
      @keyframes tr-radar { 0% { transform: scale(.35); opacity: .7; } 100% { transform: scale(1.9); opacity: 0; } }
      @keyframes tr-pin-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-7px); } }
      @keyframes tr-shadow { 0%, 100% { transform: scaleX(1); opacity: .45; } 50% { transform: scaleX(.7); opacity: .25; } }
      @keyframes tr-draw { to { stroke-dashoffset: 0; } }
      @keyframes tr-burst { 0% { transform: translate(0,0) scale(1); opacity: 1; } 100% { transform: var(--tr-to) scale(.2); opacity: 0; } }
      @keyframes tr-step-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
      @keyframes tr-pulse { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
      @keyframes tr-pop-in { from { opacity: 0; transform: translateY(18px) scale(.92); } to { opacity: 1; transform: none; } }
      .tr-stage { animation: tr-stage-in .45s cubic-bezier(.2,.8,.2,1) both; }
      .tr-fade-in { animation: tr-fade-in .4s ease-out both; }
      @media (prefers-reduced-motion: reduce) {
        .tr-stage, .tr-fade-in, .tr-anim, .tr-anim * { animation: none !important; transition: none !important; }
        .tr-draw-path { stroke-dashoffset: 0 !important; }
        .tr-burst-dot { display: none; }
      }
    `}</style>
  );
}

/**
 * Five steps (four when the job needs no tyre size), each ticked once done.
 * `current` is the stage in hand; 'done' ticks every step.
 */
export function JourneyBar({ current, includeSize }: { current: JourneyStage; includeSize: boolean }) {
  const stages = STAGES.filter((stage) => includeSize || stage.key !== 'size');
  const allDone = current === 'done';
  const currentIndex = allDone ? stages.length : stages.findIndex((stage) => stage.key === current);
  const fill = stages.length > 1 ? Math.min(1, Math.max(0, currentIndex) / (stages.length - 1)) : 0;

  return (
    <Box w="100%" mb={7} className="tr-anim" role="list" aria-label="Booking progress">
      <Box position="relative" mx="18px" h="0">
        <Box position="absolute" top="17px" left="0" right="0" h="3px" borderRadius="999px" bg={GREY} />
        <Box
          position="absolute"
          top="17px"
          left="0"
          h="3px"
          borderRadius="999px"
          bg={`linear-gradient(90deg, ${GREEN}, ${allDone ? GREEN : ORANGE})`}
          style={{ width: `${fill * 100}%`, transition: 'width .6s cubic-bezier(.2,.8,.2,1)' }}
        />
      </Box>
      <Box display="flex" justifyContent="space-between" position="relative">
        {stages.map((stage, index) => {
          const done = index < currentIndex;
          const active = index === currentIndex;
          return (
            <Box key={stage.key} role="listitem" aria-current={active ? 'step' : undefined} display="flex" flexDirection="column" alignItems="center" w="64px">
              <Box
                key={done ? `${stage.key}-done` : stage.key}
                w="36px"
                h="36px"
                borderRadius="full"
                display="flex"
                alignItems="center"
                justifyContent="center"
                fontSize="16px"
                bg={done ? GREEN : active ? '#1C1917' : '#18181B'}
                border={`2px solid ${done ? GREEN : active ? ORANGE : GREY}`}
                style={{
                  animation: done
                    ? 'tr-node-pop .45s cubic-bezier(.2,.9,.3,1.3) both'
                    : active ? 'tr-node-pulse 1.8s ease-out infinite' : undefined,
                  transition: 'background .3s, border-color .3s',
                }}
              >
                {done ? (
                  <Box w="7px" h="13px" borderRight="2.5px solid #09090B" borderBottom="2.5px solid #09090B" transform="rotate(45deg)" mt="-3px" />
                ) : (
                  <span aria-hidden="true" style={{ filter: active ? 'none' : 'grayscale(1) opacity(.55)' }}>{stage.icon}</span>
                )}
              </Box>
              <Text
                mt="6px"
                fontSize="10.5px"
                fontWeight={active ? '700' : '600'}
                color={done ? '#D4D4D8' : active ? '#FAFAFA' : '#71717A'}
                whiteSpace="nowrap"
              >
                {stage.label}
                <span className="sr-only">{done ? ' (done)' : active ? ' (current step)' : ''}</span>
              </Text>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

/** A map pin bobbing over radar rings: the phone is finding the customer. */
export function LocatingScene() {
  return (
    <Box position="relative" w="150px" h="150px" className="tr-anim" aria-hidden="true">
      <Box position="absolute" inset="0" borderRadius="full" bg="radial-gradient(circle, rgba(249,115,22,.12), rgba(9,9,11,0) 70%)" />
      {[0, 0.7, 1.4].map((delay) => (
        <Box
          key={delay}
          position="absolute"
          left="50%"
          top="58%"
          w="90px"
          h="90px"
          ml="-45px"
          mt="-45px"
          borderRadius="full"
          border={`2px solid ${ORANGE}`}
          style={{ animation: `tr-radar 2.1s ${delay}s ease-out infinite` }}
        />
      ))}
      <Box position="absolute" left="50%" top="72%" w="34px" h="8px" ml="-17px" borderRadius="full" bg="#000" style={{ animation: 'tr-shadow 1.4s ease-in-out infinite' }} />
      <Box position="absolute" left="50%" top="20%" ml="-22px" style={{ animation: 'tr-pin-bob 1.4s ease-in-out infinite' }}>
        <svg width="44" height="58" viewBox="0 0 44 58">
          <path d="M22 0C9.85 0 0 9.7 0 21.7 0 37.5 22 58 22 58s22-20.5 22-36.3C44 9.7 34.15 0 22 0Z" fill={ORANGE} />
          <circle cx="22" cy="21" r="8.5" fill="#09090B" />
        </svg>
      </Box>
    </Box>
  );
}

/** A tick that draws itself in a circle, with a small burst. */
export function SuccessTick({ size = 84, burst = true }: { size?: number; burst?: boolean }) {
  const dots = burst ? Array.from({ length: 10 }, (_, index) => {
    const angle = (index / 10) * Math.PI * 2;
    const distance = size * 0.78;
    return { index, x: Math.cos(angle) * distance, y: Math.sin(angle) * distance, color: index % 2 ? ORANGE : GREEN };
  }) : [];
  return (
    <Box position="relative" w={`${size}px`} h={`${size}px`} className="tr-anim" aria-hidden="true">
      {dots.map((dot) => (
        <Box
          key={dot.index}
          className="tr-burst-dot"
          position="absolute"
          left="50%"
          top="50%"
          w="7px"
          h="7px"
          ml="-3.5px"
          mt="-3.5px"
          borderRadius="full"
          bg={dot.color}
          style={{ ['--tr-to' as string]: `translate(${dot.x}px, ${dot.y}px)`, animation: 'tr-burst .9s .35s cubic-bezier(.2,.8,.2,1) both' }}
        />
      ))}
      <svg width={size} height={size} viewBox="0 0 52 52">
        <circle cx="26" cy="26" r="24" fill="rgba(34,197,94,.12)" stroke={GREEN} strokeWidth="2.5"
          className="tr-draw-path" strokeDasharray="151" strokeDashoffset="151"
          style={{ animation: 'tr-draw .6s cubic-bezier(.65,0,.45,1) forwards' }} />
        <path d="M15 27l7.5 7.5L38 19" fill="none" stroke={GREEN} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round"
          className="tr-draw-path" strokeDasharray="36" strokeDashoffset="36"
          style={{ animation: 'tr-draw .35s .5s cubic-bezier(.65,0,.45,1) forwards' }} />
      </svg>
    </Box>
  );
}
