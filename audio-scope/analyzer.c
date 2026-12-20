/*
 * Audio Scope: dependency-free WebAssembly audio analysis.
 *
 * Static float input[4096] and spectrum[2048], exported through pointers.
 * The caller writes 0..4096 samples and calls analyze(count, sample_rate).
 * All FFT arithmetic, windowing, and metrics are performed in Wasm.
 *
 * Build with clang --target=wasm32 -O2 -nostdlib -Wl,--no-entry and
 * explicit exports. No C runtime, libm, imports, or dynamic allocation.
 */

/* Freestanding compiler support: LLVM may lower array clearing to memset.
 * Volatile byte stores ensure this implementation cannot recursively
 * optimize its own loop back into a memset call under -O2 -nostdlib.
 * This symbol is intentionally not exported by the Wasm linker.
 */
void *memset(void *destination, int value, __SIZE_TYPE__ length) {
    volatile unsigned char *out = (volatile unsigned char *)destination;
    const unsigned char byte = (unsigned char)value;
    for (__SIZE_TYPE__ i = 0; i < length; ++i) {
        out[i] = byte;
    }
    return destination;
}

#define FFT_SIZE 4096u
#define SPECTRUM_SIZE (FFT_SIZE / 2u)
#define PI 3.14159265358979323846
#define TWO_PI (2.0 * PI)

static float input[FFT_SIZE];
static float spectrum[SPECTRUM_SIZE];
static double fft_re[FFT_SIZE];
static double fft_im[FFT_SIZE];

static float result_rms;
static float result_peak;
static float result_dominant_hz;
static float result_centroid_hz;

/* Reduce to [-pi, pi] before a convergent polynomial approximation.
 * Argument ranges in this module are small; bounded loops are sufficient.
 */
static double wrap_angle(double x) {
    while (x > PI) x -= TWO_PI;
    while (x < -PI) x += TWO_PI;
    return x;
}

/* Reduce further to [-pi/2, pi/2] for reliable Taylor accuracy.
 * 12 terms for sine and 13 for cosine are ample at this range.
 */
static double approx_sin(double x) {
    x = wrap_angle(x);
    if (x > PI * 0.5) x = PI - x;
    if (x < -PI * 0.5) x = -PI - x;
    double term = x;
    double sum = x;
    const double x2 = x * x;
    for (unsigned k = 1u; k <= 11u; ++k) {
        term *= -x2 / ((2.0 * k) * (2.0 * k + 1.0));
        sum += term;
    }
    return sum;
}

static double approx_cos(double x) {
    x = wrap_angle(x);
    double sign = 1.0;
    if (x > PI * 0.5) { x = PI - x; sign = -1.0; }
    if (x < -PI * 0.5) { x = -PI - x; sign = -1.0; }
    double term = 1.0;
    double sum = 1.0;
    const double x2 = x * x;
    for (unsigned k = 1u; k <= 12u; ++k) {
        term *= -x2 / ((2.0 * k - 1.0) * (2.0 * k));
        sum += term;
    }
    return sign * sum;
}

/* Babylonian iteration, with a scaled initial approximation. */
static double approx_sqrt(double x) {
    if (x <= 0.0) return 0.0;
    double guess = x >= 1.0 ? x : 1.0;
    /* Bring an overly large guess near the root without libm. */
    while (guess > 1.0 && guess > x / guess * 4.0) guess *= 0.5;
    for (unsigned k = 0u; k < 18u; ++k) {
        guess = 0.5 * (guess + x / guess);
    }
    return guess;
}

__attribute__((visibility("default")))
unsigned get_input_ptr(void) {
    return (unsigned)(unsigned long)input;
}

__attribute__((visibility("default")))
unsigned get_input_capacity(void) {
    return FFT_SIZE;
}

__attribute__((visibility("default")))
unsigned get_spectrum_ptr(void) {
    return (unsigned)(unsigned long)spectrum;
}

__attribute__((visibility("default")))
unsigned get_spectrum_len(void) {
    return SPECTRUM_SIZE;
}

__attribute__((visibility("default")))
float get_rms(void) {
    return result_rms;
}

__attribute__((visibility("default")))
float get_peak(void) {
    return result_peak;
}

__attribute__((visibility("default")))
float get_dominant_hz(void) {
    return result_dominant_hz;
}

__attribute__((visibility("default")))
float get_centroid_hz(void) {
    return result_centroid_hz;
}

/* In-place, iterative radix-2 Cooley-Tukey FFT with bit-reversal. */
static void forward_fft(void) {
    unsigned j = 0u;
    for (unsigned i = 1u; i < FFT_SIZE; ++i) {
        unsigned bit = FFT_SIZE >> 1u;
        while (j & bit) {
            j ^= bit;
            bit >>= 1u;
        }
        j ^= bit;
        if (i < j) {
            double temp = fft_re[i];
            fft_re[i] = fft_re[j];
            fft_re[j] = temp;
            temp = fft_im[i];
            fft_im[i] = fft_im[j];
            fft_im[j] = temp;
        }
    }

    for (unsigned len = 2u; len <= FFT_SIZE; len <<= 1u) {
        const unsigned half = len >> 1u;
        const double angle = -TWO_PI / (double)len;
        const double step_re = approx_cos(angle);
        const double step_im = approx_sin(angle);

        for (unsigned start = 0u; start < FFT_SIZE; start += len) {
            double wr = 1.0;
            double wi = 0.0;
            for (unsigned k = 0u; k < half; ++k) {
                const unsigned a = start + k;
                const unsigned b = a + half;
                const double tr = wr * fft_re[b] - wi * fft_im[b];
                const double ti = wr * fft_im[b] + wi * fft_re[b];
                const double ar = fft_re[a];
                const double ai = fft_im[a];
                fft_re[a] = ar + tr;
                fft_im[a] = ai + ti;
                fft_re[b] = ar - tr;
                fft_im[b] = ai - ti;

                const double next_wr = wr * step_re - wi * step_im;
                wi = wr * step_im + wi * step_re;
                wr = next_wr;
            }
        }
    }
}

__attribute__((visibility("default")))
void analyze(unsigned sample_count, float sample_rate) {
    result_rms = 0.0f;
    result_peak = 0.0f;
    result_dominant_hz = 0.0f;
    result_centroid_hz = 0.0f;

    for (unsigned k = 0u; k < SPECTRUM_SIZE; ++k) spectrum[k] = 0.0f;
    if (sample_count > FFT_SIZE) sample_count = FFT_SIZE;
    if (!sample_count || !(sample_rate > 0.0f)) return;

    double energy = 0.0;
    double peak = 0.0;
    for (unsigned i = 0u; i < FFT_SIZE; ++i) {
        const double sample = i < sample_count ? (double)input[i] : 0.0;
        const double abs_sample = sample < 0.0 ? -sample : sample;
        energy += sample * sample;
        if (abs_sample > peak) peak = abs_sample;

        /* Periodic Hann is appropriate for an N-point DFT. */
        const double hann = 0.5 * (1.0 - approx_cos(TWO_PI * (double)i / (double)FFT_SIZE));
        fft_re[i] = sample * hann;
        fft_im[i] = 0.0;
    }
    /* RMS uses the actual sample count; zero padding affects FFT only. */
    result_rms = (float)approx_sqrt(energy / (double)sample_count);
    result_peak = (float)peak;

    if (energy == 0.0) return;
    forward_fft();

    double sum_mag = 0.0;
    double sum_freq_mag = 0.0;
    double strongest = 0.0;
    unsigned dominant_bin = 0u;
    const double hz_per_bin = (double)sample_rate / (double)FFT_SIZE;
    for (unsigned bin = 0u; bin < SPECTRUM_SIZE; ++bin) {
        const double re = fft_re[bin];
        const double im = fft_im[bin];
        const double mag = approx_sqrt(re * re + im * im);
        spectrum[bin] = (float)mag;
        if (bin == 0u) continue; /* Exclude DC for both metrics. */
        const double frequency = hz_per_bin * (double)bin;
        sum_mag += mag;
        sum_freq_mag += frequency * mag;
        if (mag > strongest) {
            strongest = mag;
            dominant_bin = bin;
        }
    }

    result_dominant_hz = (float)(hz_per_bin * (double)dominant_bin);
    result_centroid_hz = sum_mag > 0.0 ? (float)(sum_freq_mag / sum_mag) : 0.0f;
}
