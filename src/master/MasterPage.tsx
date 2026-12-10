import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import { CircleCheck, CircleX, Download, LoaderCircle, Upload } from 'lucide-react';
import AbPlayer from './AbPlayer.tsx';
import { RangeMeter, SpectrumMeter } from './Meters.tsx';
import { FORMAT_LABELS, fetchStyles, masterTrack } from './masterClient.ts';
import type { MasterFormat, MasterResult, MasterStyle } from './masterClient.ts';

const PINK = '#ff2e97';
const CYAN = '#19e3ff';
const ORANGE = '#ff9a3c';

function sizeLabel(bytes: number): string {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

export default function MasterPage() {
  const [styles, setStyles] = useState<MasterStyle[]>([]);
  const [styleKey, setStyleKey] = useState('clean');
  const [format, setFormat] = useState<MasterFormat>('pcm24');
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<MasterResult | null>(null);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetchStyles()
      .then(setStyles)
      .catch(() => setError('The mastering server is not reachable, so styles could not be loaded.'));
  }, []);

  useEffect(() => {
    if (!result) return;
    const url = URL.createObjectURL(result.blob);
    setDownloadUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [result]);

  const pick = (f: File | undefined) => {
    if (!f) return;
    setFile(f);
    setResult(null);
    setError(null);
  };

  const run = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await masterTrack(file, styleKey, format));
    } catch (e) {
      setResult(null);
      setError(e instanceof Error ? e.message : 'Mastering failed.');
    } finally {
      setBusy(false);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    pick(e.dataTransfer.files?.[0]);
  };

  const report = result?.report;
  const active = styles.find((s) => s.key === styleKey);

  return (
    <div
      className="min-h-screen text-[#fbe8ff]"
      style={{ background: 'linear-gradient(180deg, #0b0220 0%, #1b0640 55%, #3a0a56 100%)' }}
    >
      <div className="mx-auto max-w-5xl space-y-8 px-6 py-10">
        <header>
          <h1
            className="text-4xl font-black uppercase italic tracking-tight md:text-5xl"
            style={{ color: PINK, textShadow: `0 0 28px ${PINK}99, 3px 3px 0 ${CYAN}55` }}
          >
            Master
          </h1>
          <p className="mt-2 max-w-2xl text-sm text-[#b79ad6]">
            Drop in your mix. Pick a style. Every number is measured, nothing is guessed, and your file is not kept after the response.
          </p>
          <div className="mt-4 h-1 w-40 rounded" style={{ background: `linear-gradient(90deg, ${ORANGE}, ${PINK}, ${CYAN})` }} />
        </header>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={`rounded-2xl border-2 border-dashed p-8 text-center transition ${
            dragging ? 'border-[#ff2e97] bg-[#ff2e97]/10' : 'border-[#4b2a7a] bg-[#1a0836]/60'
          }`}
        >
          <Upload className="mx-auto h-8 w-8" style={{ color: PINK }} />
          {file ? (
            <p className="mt-3 font-semibold">
              {file.name} <span className="font-normal text-[#b79ad6]">· {sizeLabel(file.size)}</span>
            </p>
          ) : (
            <p className="mt-3 text-[#b79ad6]">Drag a WAV, FLAC, MP3 or OGG here</p>
          )}
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
            className="mt-4 rounded-lg px-5 py-2 font-bold text-[#12031f] transition hover:brightness-110 disabled:opacity-50"
            style={{ background: ORANGE }}
          >
            {file ? 'Choose a different file' : 'Choose file'}
          </button>
          <input
            ref={inputRef}
            type="file"
            accept="audio/*,.wav,.flac"
            className="hidden"
            onChange={(e: ChangeEvent<HTMLInputElement>) => pick(e.target.files?.[0])}
          />
        </div>

        <section>
          <h2 className="mb-3 text-xs font-bold uppercase tracking-widest text-[#b79ad6]">Style</h2>
          <div className="grid gap-3 md:grid-cols-3">
            {styles.map((s) => (
              <button
                type="button"
                key={s.key}
                onClick={() => setStyleKey(s.key)}
                aria-pressed={styleKey === s.key}
                className={`rounded-xl border p-4 text-left transition ${
                  styleKey === s.key
                    ? 'border-[#ff2e97] bg-[#ff2e97]/10 shadow-[0_0_24px_#ff2e9755]'
                    : 'border-[#3a1d63] bg-[#1a0836]/60 hover:border-[#7c5ba3]'
                }`}
              >
                <div className="text-lg font-black uppercase italic" style={{ color: styleKey === s.key ? PINK : '#fbe8ff' }}>
                  {s.label}
                </div>
                <div className="mt-1 text-xs text-[#b79ad6]">{s.blurb}</div>
                <div className="mt-3 font-mono text-[11px] text-[#7c5ba3]">
                  {s.target_lufs} LUFS · {s.ceiling_dbtp} dBTP ceiling
                </div>
              </button>
            ))}
          </div>
        </section>

        <section className="flex flex-wrap items-center gap-4">
          <div className="flex rounded-lg border border-[#4b2a7a] p-1" role="group" aria-label="Download format">
            {(Object.keys(FORMAT_LABELS) as MasterFormat[]).map((f) => (
              <button
                type="button"
                key={f}
                onClick={() => setFormat(f)}
                aria-pressed={format === f}
                className={`rounded-md px-3 py-1.5 text-xs font-bold transition ${
                  format === f ? 'bg-[#19e3ff] text-[#12031f]' : 'text-[#b79ad6] hover:text-white'
                }`}
              >
                {FORMAT_LABELS[f]}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void run()}
            disabled={!file || busy || !styles.length}
            className="flex items-center gap-2 rounded-lg px-6 py-3 font-black uppercase tracking-wider text-[#12031f] shadow-[0_0_26px_#ff2e9777] transition hover:brightness-110 disabled:opacity-40 disabled:shadow-none"
            style={{ background: PINK }}
          >
            {busy && <LoaderCircle className="h-5 w-5 animate-spin" />}
            {busy ? 'Mastering…' : result ? `Master again as ${active?.label ?? ''}` : `Master as ${active?.label ?? '…'}`}
          </button>
        </section>

        {error && (
          <div className="flex items-start gap-2 rounded-xl border border-[#ff3b3b]/50 bg-[#ff3b3b]/10 p-4 text-sm" role="alert">
            <CircleX className="mt-0.5 h-4 w-4 shrink-0 text-[#ff3b3b]" /> {error}
          </div>
        )}

        {report && result && file && (
          <div className="space-y-8">
            <div
              className={`flex items-center gap-2 text-sm ${report.within_target ? 'text-[#7dffb2]' : 'text-[#ff9a3c]'}`}
              role="status"
            >
              <CircleCheck className="h-4 w-4" />
              {report.within_target
                ? `Landed on target: ${report.after.lufs} LUFS, ${report.after.true_peak_db} dBTP.`
                : `Close to target, not on it: ${report.after.lufs} LUFS, ${report.after.true_peak_db} dBTP.`}
            </div>

            <section className="grid gap-4 md:grid-cols-2">
              <RangeMeter
                label="Loudness (integrated)"
                min={-30}
                max={0}
                before={report.before.lufs}
                after={report.after.lufs}
                marker={report.style.target_lufs}
                markerLabel="target"
                unit="LUFS"
              />
              <RangeMeter
                label="True peak"
                min={-12}
                max={1}
                before={report.before.true_peak_db}
                after={report.after.true_peak_db}
                marker={report.style.ceiling_dbtp}
                markerLabel="ceiling"
                unit="dBTP"
                dangerAbove={0}
              />
            </section>
            <p className="-mt-4 text-xs text-[#7c5ba3]">
              <span style={{ color: CYAN }}>■ before</span> · <span style={{ color: PINK }}>■ after</span> · loudness by ITU-R BS.1770 (K-weighted, gated), true
              peak at 8× oversampling.
            </p>

            <section>
              <h2 className="mb-3 text-xs font-bold uppercase tracking-widest text-[#b79ad6]">Spectrum</h2>
              <SpectrumMeter spectrum={report.spectrum} />
              <p className="mt-1 text-xs text-[#7c5ba3]">
                Average over the whole track, 30 Hz to 20 kHz. <span style={{ color: CYAN }}>Before</span> and <span style={{ color: PINK }}>after</span> share one scale.
              </p>
            </section>

            <section className="rounded-2xl border border-[#3a1d63] bg-[#1a0836]/70 p-5">
              <h2 className="mb-4 text-xs font-bold uppercase tracking-widest text-[#b79ad6]">A / B</h2>
              <AbPlayer original={file} mastered={result.blob} originalLufs={report.before.lufs} masteredLufs={report.after.lufs} />
            </section>

            <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-[#3a1d63] bg-[#1a0836]/70 p-5">
              <div className="space-y-1 text-xs text-[#b79ad6]">
                <div className="font-mono">
                  Input gain {report.chain.input_gain_db > 0 ? '+' : ''}
                  {report.chain.input_gain_db} dB · compressor up to {report.chain.compressor_max_reduction_db} dB · limiter up to{' '}
                  {report.chain.limiter_max_reduction_db} dB
                </div>
                <div>
                  {FORMAT_LABELS[report.format]} · {(report.sample_rate / 1000).toFixed(1)} kHz · {report.channels === 1 ? 'mono' : 'stereo'} ·{' '}
                  {sizeLabel(result.blob.size)}
                </div>
              </div>
              {downloadUrl && (
                <a
                  href={downloadUrl}
                  download={result.filename}
                  className="flex items-center gap-2 rounded-lg px-6 py-3 font-black uppercase tracking-wider text-[#12031f] transition hover:brightness-110"
                  style={{ background: ORANGE }}
                >
                  <Download className="h-5 w-5" /> Download {FORMAT_LABELS[report.format]}
                </a>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
