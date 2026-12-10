// Talks to the mastering API (api/main.py, mastering_engine.py).
//
// POST /api/master sends the original file and gets the mastered WAV back. The
// before/after measurements ride along in the X-Master-Report header, so
// nothing is stored on the server between requests.

export type MasterFormat = 'pcm24' | 'float32';

export interface MasterStyle {
  key: string;
  label: string;
  blurb: string;
  target_lufs: number;
  ceiling_dbtp: number;
}

export interface Measurements {
  lufs: number;
  true_peak_db: number;
  sample_peak_db: number;
}

export interface MasterReport {
  style: { key: string; label: string; target_lufs: number; ceiling_dbtp: number };
  format: MasterFormat;
  sample_rate: number;
  channels: number;
  duration_sec: number;
  before: Measurements;
  after: Measurements;
  chain: { input_gain_db: number; compressor_max_reduction_db: number; limiter_max_reduction_db: number };
  spectrum: { freqs_hz: number[]; before_db: number[]; after_db: number[] };
  within_target: boolean;
}

export interface MasterResult {
  blob: Blob;
  report: MasterReport;
  filename: string;
}

export const FORMAT_LABELS: Record<MasterFormat, string> = {
  pcm24: '24-bit WAV',
  float32: '32-bit float WAV',
};

async function errorMessage(res: Response): Promise<string> {
  try {
    const body = await res.json();
    if (body && typeof body.error === 'string') return body.error;
  } catch {
    /* not JSON */
  }
  return `The mastering server answered with an error (${res.status}).`;
}

export async function fetchStyles(): Promise<MasterStyle[]> {
  const res = await fetch('/api/master/styles');
  if (!res.ok) throw new Error(await errorMessage(res));
  const body = await res.json();
  return body.styles as MasterStyle[];
}

export async function masterTrack(file: File, style: string, format: MasterFormat): Promise<MasterResult> {
  const params = new URLSearchParams({ style, format, filename: file.name });
  let res: Response;
  try {
    res = await fetch(`/api/master?${params}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
  } catch {
    throw new Error('Could not reach the mastering server. Check your connection and try again.');
  }
  if (!res.ok) throw new Error(await errorMessage(res));
  const header = res.headers.get('x-master-report');
  if (!header) throw new Error('The server returned audio without its measurements.');
  const report = JSON.parse(header) as MasterReport;
  const named = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '');
  return { blob: await res.blob(), report, filename: named ? named[1] : `mastered_${style}.wav` };
}
