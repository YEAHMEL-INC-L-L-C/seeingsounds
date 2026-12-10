import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';

interface Props {
  original: File;
  mastered: Blob;
  /** Loudness of each version, so the A/B can be level-matched. */
  originalLufs: number;
  masteredLufs: number;
}

type Side = 'original' | 'mastered';

function fmt(sec: number): string {
  return `${Math.floor(sec / 60)}:${Math.floor(sec % 60).toString().padStart(2, '0')}`;
}

/**
 * Plays the original and the mastered file in lockstep and switches between
 * them without losing your place. Level match turns the mastered version down
 * to the original's loudness, so you hear what the chain did to the sound
 * rather than just "louder".
 */
export default function AbPlayer({ original, mastered, originalLufs, masteredLufs }: Props) {
  const ctxRef = useRef<AudioContext | null>(null);
  const buffers = useRef<{ original: AudioBuffer; mastered: AudioBuffer } | null>(null);
  const gains = useRef<{ original: GainNode; mastered: GainNode } | null>(null);
  const sources = useRef<AudioBufferSourceNode[]>([]);
  const startedAt = useRef(0); // ctx time that corresponds to position 0
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [side, setSide] = useState<Side>('mastered');
  const [levelMatch, setLevelMatch] = useState(true);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const positionRef = useRef(0);

  const matchGain = Math.pow(10, (originalLufs - masteredLufs) / 20);

  const applyGains = useCallback(
    (nextSide: Side, match: boolean) => {
      const ctx = ctxRef.current;
      const g = gains.current;
      if (!ctx || !g) return;
      const t = ctx.currentTime;
      const target = {
        original: nextSide === 'original' ? 1 : 0,
        mastered: nextSide === 'mastered' ? (match ? matchGain : 1) : 0,
      };
      (['original', 'mastered'] as const).forEach((k) => {
        g[k].gain.cancelScheduledValues(t);
        g[k].gain.setTargetAtTime(target[k], t, 0.01);
      });
    },
    [matchGain],
  );

  useEffect(() => {
    let cancelled = false;
    const ctx = new AudioContext();
    ctxRef.current = ctx;
    (async () => {
      try {
        const [a, b] = await Promise.all([original.arrayBuffer(), mastered.arrayBuffer()]);
        const [orig, mast] = await Promise.all([ctx.decodeAudioData(a), ctx.decodeAudioData(b)]);
        if (cancelled) return;
        buffers.current = { original: orig, mastered: mast };
        gains.current = { original: ctx.createGain(), mastered: ctx.createGain() };
        gains.current.original.connect(ctx.destination);
        gains.current.mastered.connect(ctx.destination);
        setDuration(Math.min(orig.duration, mast.duration));
        setReady(true);
      } catch {
        if (!cancelled) setFailed("Your browser couldn't decode one of the files for A/B listening. You can still download the master.");
      }
    })();
    return () => {
      cancelled = true;
      sources.current.forEach((s) => s.stop());
      sources.current = [];
      void ctx.close();
    };
  }, [original, mastered]);

  useEffect(() => {
    applyGains(side, levelMatch);
  }, [side, levelMatch, ready, applyGains]);

  const stopSources = () => {
    sources.current.forEach((s) => {
      s.onended = null;
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    });
    sources.current = [];
  };

  const startAt = useCallback(
    (offset: number) => {
      const ctx = ctxRef.current;
      const b = buffers.current;
      const g = gains.current;
      if (!ctx || !b || !g) return;
      stopSources();
      void ctx.resume();
      sources.current = (['original', 'mastered'] as const).map((k) => {
        const src = ctx.createBufferSource();
        src.buffer = b[k];
        src.connect(g[k]);
        src.start(0, offset);
        return src;
      });
      sources.current[0].onended = () => {
        if (ctx.currentTime - startedAt.current >= duration - 0.05) {
          positionRef.current = 0;
          setPosition(0);
          setPlaying(false);
        }
      };
      startedAt.current = ctx.currentTime - offset;
      setPlaying(true);
    },
    [duration],
  );

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const ctx = ctxRef.current;
      if (ctx) {
        positionRef.current = Math.min(duration, ctx.currentTime - startedAt.current);
        setPosition(positionRef.current);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, duration]);

  const toggle = () => {
    if (playing) {
      stopSources();
      setPlaying(false);
    } else {
      startAt(positionRef.current);
    }
  };

  const seek = (t: number) => {
    positionRef.current = t;
    setPosition(t);
    if (playing) startAt(t);
  };

  if (failed) return <p className="text-sm text-[#ff9a3c]">{failed}</p>;

  const sideButton = (key: Side, label: string) => (
    <button
      type="button"
      onClick={() => setSide(key)}
      aria-pressed={side === key}
      className={`flex-1 rounded-lg px-4 py-3 text-sm font-bold uppercase tracking-widest transition ${
        side === key
          ? key === 'mastered'
            ? 'bg-[#ff2e97] text-[#12031f] shadow-[0_0_22px_#ff2e9788]'
            : 'bg-[#19e3ff] text-[#12031f] shadow-[0_0_22px_#19e3ff66]'
          : 'border border-[#4b2a7a] text-[#b79ad6] hover:border-[#ff2e97]'
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={toggle}
          disabled={!ready}
          aria-label={playing ? 'Pause' : 'Play'}
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#ff9a3c] text-[#12031f] transition hover:brightness-110 disabled:opacity-40"
        >
          {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
        </button>
        <input
          type="range"
          min={0}
          max={duration || 1}
          step={0.01}
          value={position}
          disabled={!ready}
          onChange={(e) => seek(Number(e.target.value))}
          aria-label="Position"
          className="h-2 flex-1 accent-[#ff2e97]"
        />
        <span className="w-24 text-right font-mono text-xs text-[#b79ad6]">
          {fmt(position)} / {fmt(duration)}
        </span>
      </div>
      <div className="flex gap-3">
        {sideButton('original', 'A · Original')}
        {sideButton('mastered', 'B · Mastered')}
      </div>
      <label className="flex cursor-pointer items-center gap-2 text-xs text-[#b79ad6]">
        <input type="checkbox" checked={levelMatch} onChange={(e) => setLevelMatch(e.target.checked)} className="accent-[#ff2e97]" />
        Match loudness for the comparison
        <span className="text-[#7c5ba3]">
          (mastered plays {matchGain < 1 ? `${(-20 * Math.log10(matchGain)).toFixed(1)} dB quieter` : 'at full level'} while on)
        </span>
      </label>
      {!ready && <p className="text-xs text-[#7c5ba3]">Loading both versions…</p>}
    </div>
  );
}
