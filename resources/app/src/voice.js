import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import silk from 'silk-wasm';

/** 语音发送的上限：一条语音最长 60 秒、原文 200 字，超过就拒绝而不是截断。 */
export const MAX_VOICE_SECONDS = 60;
export const MAX_VOICE_CHARS = 200;
export const MAX_SILK_BYTES = 8 * 1024 * 1024;

const PS_SCRIPT = (out, rate, voiceName) => [
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  voiceName ? 'try { $s.SelectVoice(' + JSON.stringify(voiceName) + ') } catch { }' : '',
  '$s.Rate = ' + String(rate),
  '$s.SetOutputToWaveFile(' + JSON.stringify(out) + ')',
  '$s.Speak([Console]::In.ReadToEnd())',
  '$s.Dispose()'
].filter(Boolean).join("\n");

function runPowerShell(script, input) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
    child.on('error', (error) => reject(Object.assign(new Error('TTS_ENGINE_UNAVAILABLE'), { code: 'TTS_ENGINE_UNAVAILABLE', cause: error })));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(Object.assign(new Error('TTS_FAILED: ' + (stderr.trim() || 'exit ' + code)), { code: 'TTS_FAILED' }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(String(input ?? ''));
  });
}

/** 文字 → WAV（Windows 自带的 System.Speech）。没有中文语音包时这里会以 TTS_FAILED 失败。 */
export async function synthesizeWav(text, { voice = '', rate = 0 } = {}) {
  const clean = String(text ?? '').trim();
  if (!clean) throw Object.assign(new Error('TTS_TEXT_REQUIRED'), { code: 'TTS_TEXT_REQUIRED' });
  if (clean.length > MAX_VOICE_CHARS) throw Object.assign(new Error('TTS_TEXT_TOO_LONG'), { code: 'TTS_TEXT_TOO_LONG' });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alcor-voice-'));
  const file = path.join(dir, 'voice.wav');
  try {
    await runPowerShell(PS_SCRIPT(file, Math.max(-10, Math.min(10, Number(rate) || 0)), String(voice || '')), clean);
    const wav = await readFile(file);
    if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF') throw Object.assign(new Error('TTS_OUTPUT_INVALID'), { code: 'TTS_OUTPUT_INVALID' });
    return wav;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** WAV → SILK（QQ 语音的实际格式）。silk-wasm 已在安装包内，无需外部工具。 */
export async function wavToSilk(wav) {
  const budget = Number(process.env.ALCOR_SILK_TIMEOUT_MS) || 20000;
  const encoded = await Promise.race([
    silk.encode(wav, 0),
    new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('SILK_ENCODE_TIMEOUT'), { code: 'SILK_ENCODE_TIMEOUT' })), budget).unref?.())
  ]);
  const data = Buffer.from(encoded.data);
  if (!data.length || data.length > MAX_SILK_BYTES) throw Object.assign(new Error('SILK_SIZE_INVALID'), { code: 'SILK_SIZE_INVALID' });
  if (Math.ceil(encoded.duration / 1000) > MAX_VOICE_SECONDS) throw Object.assign(new Error('VOICE_TOO_LONG'), { code: 'VOICE_TOO_LONG' });
  return { data, duration: encoded.duration };
}

/** 校验并解出 base64:// 形式的 SILK（首字节 0x02 或 0x01，后跟 #!SILK_V3）。 */
export function decodeBase64Silk(input) {
  const text = String(input ?? '');
  if (!text.startsWith('base64://')) throw Object.assign(new Error('VOICE_AUDIO_INVALID'), { code: 'VOICE_AUDIO_INVALID' });
  const value = text.slice(9);
  if (!value || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw Object.assign(new Error('VOICE_AUDIO_INVALID'), { code: 'VOICE_AUDIO_INVALID' });
  const data = Buffer.from(value, 'base64');
  if (data.length > MAX_SILK_BYTES) throw Object.assign(new Error('VOICE_AUDIO_TOO_LARGE'), { code: 'VOICE_AUDIO_TOO_LARGE' });
  const header = data.toString('ascii', 1, 10);
  if (header !== '#!SILK_V3') throw Object.assign(new Error('VOICE_AUDIO_INVALID'), { code: 'VOICE_AUDIO_INVALID' });
  return data;
}

/** 文字或现成 SILK → 可以直接塞进 record 段的 base64:// 串。 */
export async function buildVoice({ text, audio, voice, rate } = {}) {
  if (audio) return { file: 'base64://' + decodeBase64Silk(audio).toString('base64'), duration: null, synthesized: false };
  const wav = await synthesizeWav(text, { voice, rate });
  const { data, duration } = await wavToSilk(wav);
  return { file: 'base64://' + data.toString('base64'), duration, synthesized: true };
}
