//! Pure-Rust Shazam v2 audio fingerprinting matching shazamio-core / SongRec bit-for-bit.
//! Expects 16 kHz mono signed 16-bit PCM samples.

use std::collections::BTreeMap;
use std::f64::consts::PI;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use rustfft::num_complex::Complex;
use rustfft::FftPlanner;

const SAMPLE_RATE_HZ: u32 = 16_000;
const FRAME_LENGTH: usize = 2048;
const HOP_LENGTH: usize = 128;
const BIN_COUNT: usize = FRAME_LENGTH / 2 + 1; // 1025
const HISTORY_LENGTH: usize = 256;

const PEAK_LAG: usize = 45;
const REFERENCE_LAG: usize = 48;
const FREQUENCY_NEIGHBOUR_DISTANCES: [usize; 4] = [2, 3, 6, 9];
const TIME_NEIGHBOUR_DISTANCES: [usize; 7] = [4, 7, 14, 21, 28, 35, 42];
const SPREAD_BACK_LAGS: [usize; 3] = [1, 3, 6];
const FIRST_PEAK_BIN: usize = 10;
const LAST_PEAK_BIN: usize = 1014;
const MIN_PEAK_POWER: f32 = 1.0 / 64.0;
const REFINED_BIN_HZ_NUMERATOR: u32 = 125;
const REFINED_BIN_HZ_DENOMINATOR: u32 = 1024;

const DATA_URI_PREFIX: &str = "data:audio/vnd.shazam.sig;base64,";
const HEADER_LENGTH: usize = 48;
const HEADER_MAGIC: u32 = 0xcafe_2580;
const HEADER_SECOND_MAGIC: u32 = 0x9411_9c00;
const HEADER_FIXED_VALUE: u32 = 0x007c_0000;
const SAMPLE_RATE_ID_16K: u32 = 3;
const SAMPLE_RATE_ID_SHIFT: u32 = 27;
const BODY_MAGIC: u32 = 0x4000_0000;
const BAND_MARKER_BASE: u32 = 0x6003_0040;
const FRAME_ESCAPE: u8 = 0xff;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FrequencyBand {
    Hz250To520 = 0,
    Hz520To1450 = 1,
    Hz1450To3500 = 2,
    Hz3500To5500 = 3,
}

impl FrequencyBand {
    pub fn containing(frequency_hz: u32) -> Option<Self> {
        match frequency_hz {
            250..=519 => Some(Self::Hz250To520),
            520..=1449 => Some(Self::Hz520To1450),
            1450..=3499 => Some(Self::Hz1450To3500),
            3500..=5500 => Some(Self::Hz3500To5500),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FrequencyPeak {
    pub frame: u32,
    pub magnitude: u16,
    pub refined_bin: u16,
}

pub struct ShazamSignature {
    pub uri: String,
    pub sample_ms: u64,
    #[allow(dead_code)]
    pub peak_count: usize,
}

#[derive(Clone)]
struct Frame {
    power: [f32; BIN_COUNT],
    spread: [f32; BIN_COUNT],
}

struct History {
    frames: Vec<Frame>,
    count: usize,
}

impl History {
    fn new() -> Self {
        let silence = Frame {
            power: [0.0; BIN_COUNT],
            spread: [0.0; BIN_COUNT],
        };
        Self {
            frames: vec![silence; HISTORY_LENGTH],
            count: 0,
        }
    }

    fn slot(&self, lag: usize) -> usize {
        (self.count + HISTORY_LENGTH - 1 - lag) % HISTORY_LENGTH
    }

    fn ago(&self, lag: usize) -> &Frame {
        &self.frames[self.slot(lag)]
    }

    fn ago_mut(&mut self, lag: usize) -> &mut Frame {
        let slot = self.slot(lag);
        &mut self.frames[slot]
    }
}

fn hann_window() -> Vec<f32> {
    let period = (FRAME_LENGTH + 1) as f64;
    (1..=FRAME_LENGTH)
        .map(|pos| (PI * pos as f64 / period).sin().powi(2) as f32)
        .collect()
}

fn log_magnitude(power: f32) -> f32 {
    power.ln().max(1.0 / 64.0) * 1477.3 + 6144.0
}

fn refine_bin(bin: usize, below: f32, peak: f32, above: f32) -> u16 {
    let curvature = peak * 2.0 - below - above;
    let vertex_offset = (above - below) * 32.0 / curvature;
    (bin as i32 * 64 + vertex_offset as i32) as u16
}

fn pick_peaks(history: &History, peaks: &mut BTreeMap<FrequencyBand, Vec<FrequencyPeak>>) {
    let frame_index = (history.count - 1 - PEAK_LAG) as u32;
    let candidate = &history.ago(PEAK_LAG).power;
    let reference = &history.ago(REFERENCE_LAG).spread;
    let time_neighbours: Vec<&[f32; BIN_COUNT]> = TIME_NEIGHBOUR_DISTANCES
        .iter()
        .flat_map(|distance| [REFERENCE_LAG - distance, REFERENCE_LAG + distance])
        .map(|lag| &history.ago(lag).spread)
        .collect();

    for bin in FIRST_PEAK_BIN..=LAST_PEAK_BIN {
        let power = candidate[bin];
        let below = bin - 1;
        if power < MIN_PEAK_POWER || power < reference[below] {
            continue;
        }
        let beats_freq = FREQUENCY_NEIGHBOUR_DISTANCES
            .iter()
            .all(|d| power > reference[below - d] && power > reference[below + d]);
        let beats_time = time_neighbours.iter().all(|frame| power > frame[below]);
        if !beats_freq || !beats_time {
            continue;
        }

        let magnitude = log_magnitude(power);
        let refined_bin = refine_bin(
            bin,
            log_magnitude(candidate[bin - 1]),
            magnitude,
            log_magnitude(candidate[bin + 1]),
        );
        let frequency_hz =
            u32::from(refined_bin) * REFINED_BIN_HZ_NUMERATOR / REFINED_BIN_HZ_DENOMINATOR;
        let Some(band) = FrequencyBand::containing(frequency_hz) else {
            continue;
        };
        peaks.entry(band).or_default().push(FrequencyPeak {
            frame: frame_index,
            magnitude: magnitude as u16,
            refined_bin,
        });
    }
}

pub fn encode_peaks(peaks: &[FrequencyPeak]) -> Vec<u8> {
    let mut encoded = Vec::with_capacity(peaks.len() * 5);
    let mut previous_frame = 0u32;
    for peak in peaks {
        let mut delta = peak
            .frame
            .checked_sub(previous_frame)
            .expect("the peaks of a band are in frame order");
        if delta >= u32::from(FRAME_ESCAPE) {
            encoded.push(FRAME_ESCAPE);
            encoded.extend_from_slice(&peak.frame.to_le_bytes());
            delta = 0;
        }
        encoded.push(delta as u8);
        encoded.extend_from_slice(&peak.magnitude.to_le_bytes());
        encoded.extend_from_slice(&peak.refined_bin.to_le_bytes());
        previous_frame = peak.frame;
    }
    encoded
}

pub fn encode_fingerprint(
    sample_count: u32,
    peaks_by_band: &BTreeMap<FrequencyBand, Vec<FrequencyPeak>>,
) -> Vec<u8> {
    let mut body = Vec::new();
    for (band, peaks) in peaks_by_band {
        if peaks.is_empty() {
            continue;
        }
        let encoded = encode_peaks(peaks);
        body.extend_from_slice(&(BAND_MARKER_BASE + *band as u32).to_le_bytes());
        body.extend_from_slice(&(encoded.len() as u32).to_le_bytes());
        body.extend_from_slice(&encoded);
        let padded = body.len().next_multiple_of(4);
        body.resize(padded, 0);
    }

    let body_length = (body.len() + 8) as u32;
    let padded_sample_count = sample_count + SAMPLE_RATE_HZ * 24 / 100;
    let words = [
        HEADER_MAGIC,
        0,
        body_length,
        HEADER_SECOND_MAGIC,
        0,
        0,
        0,
        SAMPLE_RATE_ID_16K << SAMPLE_RATE_ID_SHIFT,
        0,
        0,
        padded_sample_count,
        HEADER_FIXED_VALUE,
        BODY_MAGIC,
        body_length,
    ];
    let mut out = Vec::with_capacity(HEADER_LENGTH + body_length as usize);
    for word in words {
        out.extend_from_slice(&word.to_le_bytes());
    }
    out.extend_from_slice(&body);
    let checksum = crc32fast::hash(&out[8..]);
    out[4..8].copy_from_slice(&checksum.to_le_bytes());
    out
}

pub fn duration_ms(sample_count: u32) -> u64 {
    (sample_count as f32 / SAMPLE_RATE_HZ as f32 * 1000.0) as u64
}

pub fn generate_signature(samples_16k_mono: &[i16]) -> ShazamSignature {
    let mut planner = FftPlanner::<f64>::new();
    let fft = planner.plan_fft_forward(FRAME_LENGTH);
    let mut fft_buf = vec![Complex { re: 0.0, im: 0.0 }; FRAME_LENGTH];
    let window = hann_window();
    let mut samples = [0i16; FRAME_LENGTH];
    let mut history = History::new();
    let mut peaks: BTreeMap<FrequencyBand, Vec<FrequencyPeak>> = BTreeMap::new();

    let (hops, _) = samples_16k_mono.as_chunks::<HOP_LENGTH>();
    for hop in hops {
        samples.copy_within(HOP_LENGTH.., 0);
        samples[FRAME_LENGTH - HOP_LENGTH..].copy_from_slice(hop);

        for (slot, (&s, &w)) in fft_buf.iter_mut().zip(samples.iter().zip(&window)) {
            slot.re = (s as f32 * w) as f64;
            slot.im = 0.0;
        }
        fft.process(&mut fft_buf);

        let mut power = [0.0f32; BIN_COUNT];
        for (dst, c) in power.iter_mut().zip(fft_buf.iter()) {
            *dst = ((c.re * c.re + c.im * c.im) / 131_072.0).max(1e-10) as f32;
        }

        let mut spread = power;
        for (bin, triple) in power.windows(3).enumerate() {
            spread[bin] = triple[0].max(triple[1]).max(triple[2]);
        }

        history.count += 1;
        for lag in SPREAD_BACK_LAGS {
            let earlier = &mut history.ago_mut(lag).spread;
            for (ev, &val) in earlier.iter_mut().zip(&spread) {
                *ev = ev.max(val);
            }
        }
        *history.ago_mut(0) = Frame { power, spread };

        if history.count > PEAK_LAG {
            pick_peaks(&history, &mut peaks);
        }
    }

    let sample_count = samples_16k_mono.len() as u32;
    let peak_count = peaks.values().map(Vec::len).sum();
    let encoded = encode_fingerprint(sample_count, &peaks);
    ShazamSignature {
        uri: format!("{DATA_URI_PREFIX}{}", BASE64.encode(&encoded)),
        sample_ms: duration_ms(sample_count),
        peak_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_u32(buf: &[u8], off: usize) -> u32 {
        u32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
    }

    #[test]
    fn test_hann_window_symmetry_and_nonzero_ends() {
        let w = hann_window();
        assert_eq!(w.len(), FRAME_LENGTH);
        assert!(w[0] > 0.0);
        assert!((w[0] - w[FRAME_LENGTH - 1]).abs() < 1e-6);
        assert!((w[FRAME_LENGTH / 2] - 1.0).abs() < 1e-3);
    }

    #[test]
    fn test_frequency_band_boundaries() {
        assert_eq!(FrequencyBand::containing(249), None);
        assert_eq!(
            FrequencyBand::containing(250),
            Some(FrequencyBand::Hz250To520)
        );
        assert_eq!(
            FrequencyBand::containing(519),
            Some(FrequencyBand::Hz250To520)
        );
        assert_eq!(
            FrequencyBand::containing(520),
            Some(FrequencyBand::Hz520To1450)
        );
        assert_eq!(
            FrequencyBand::containing(1450),
            Some(FrequencyBand::Hz1450To3500)
        );
        assert_eq!(
            FrequencyBand::containing(3500),
            Some(FrequencyBand::Hz3500To5500)
        );
        assert_eq!(
            FrequencyBand::containing(5500),
            Some(FrequencyBand::Hz3500To5500)
        );
        assert_eq!(FrequencyBand::containing(5501), None);
    }

    #[test]
    fn test_encode_peaks_with_frame_escape_and_alignment() {
        let peaks = vec![
            FrequencyPeak {
                frame: 10,
                magnitude: 0x1122,
                refined_bin: 0x3344,
            },
            FrequencyPeak {
                frame: 300,
                magnitude: 0x5566,
                refined_bin: 0x7788,
            },
        ];
        let enc = encode_peaks(&peaks);
        // Peak 1: 5 bytes; Peak 2: 1 (0xff) + 4 (u32 frame) + 1 (0 delta) + 2 + 2 = 10 bytes => total 15
        assert_eq!(enc.len(), 15);
        assert_eq!(enc[0], 10);
        assert_eq!(enc[5], 0xff);
        assert_eq!(read_u32(&enc, 6), 300);
        assert_eq!(enc[10], 0);
        assert_eq!(u16::from_le_bytes([enc[11], enc[12]]), 0x5566);
        assert_eq!(u16::from_le_bytes([enc[13], enc[14]]), 0x7788);

        let mut map = BTreeMap::new();
        map.insert(FrequencyBand::Hz520To1450, Vec::new());
        map.insert(FrequencyBand::Hz1450To3500, peaks);
        map.insert(
            FrequencyBand::Hz250To520,
            vec![FrequencyPeak {
                frame: 1,
                magnitude: 10,
                refined_bin: 20,
            }],
        );
        let bytes = encode_fingerprint(16_000, &map);
        let body_len = (bytes.len() - HEADER_LENGTH) as u32;
        assert_eq!(read_u32(&bytes, 0), HEADER_MAGIC);
        assert_eq!(read_u32(&bytes, 4), crc32fast::hash(&bytes[8..]));
        assert_eq!(read_u32(&bytes, 8), body_len);
        assert_eq!(read_u32(&bytes, 12), HEADER_SECOND_MAGIC);
        assert_eq!(read_u32(&bytes, 28), 3 << 27);
        assert_eq!(read_u32(&bytes, 40), 16_000 + 3_840);
        assert_eq!(read_u32(&bytes, 44), HEADER_FIXED_VALUE);
        assert_eq!(read_u32(&bytes, 48), BODY_MAGIC);
        assert_eq!(read_u32(&bytes, 52), body_len);

        // Bands are sorted ascending and padded to multiples of 4
        let mut off = 56;
        let mut markers = Vec::new();
        while off < bytes.len() {
            markers.push(read_u32(&bytes, off));
            let len = read_u32(&bytes, off + 4) as usize;
            off += 8 + len.next_multiple_of(4);
        }
        assert_eq!(markers, vec![BAND_MARKER_BASE, BAND_MARKER_BASE + 2]);
        assert_eq!(off, bytes.len());
    }

    #[test]
    fn test_silence_produces_zero_peaks_and_duration_ms() {
        assert_eq!(duration_ms(4016), 250);
        let silence = vec![0i16; 16_000 * 2];
        let sig = generate_signature(&silence);
        assert_eq!(sig.peak_count, 0);
        assert_eq!(sig.sample_ms, 2000);
        assert!(sig.uri.starts_with(DATA_URI_PREFIX));
    }

    #[test]
    fn test_signature_generates_peaks_on_pulsed_multitone() {
        let n = 16_000 * 4;
        let mut samples = Vec::with_capacity(n);
        for i in 0..n {
            let t = i as f64 / 16_000.0;
            // Pulsed tones so peaks are local maxima in time as well as frequency
            let gate = if ((t * 4.0) as i32) % 2 == 0 {
                (PI * ((t * 4.0) % 1.0)).sin()
            } else {
                0.0
            };
            let v = (2.0 * PI * 440.0 * t).sin() * 0.35
                + (2.0 * PI * 980.0 * t).sin() * 0.30
                + (2.0 * PI * 2200.0 * t).sin() * 0.25
                + (2.0 * PI * 4100.0 * t).sin() * 0.15;
            samples.push((v * gate * 16_000.0).clamp(i16::MIN as f64, i16::MAX as f64) as i16);
        }
        let sig = generate_signature(&samples);
        assert!(sig.uri.starts_with(DATA_URI_PREFIX));
        assert!(sig.sample_ms >= 3900);
        assert!(
            sig.peak_count > 0,
            "expected peaks on pulsed multi-tone signal"
        );
    }
}
