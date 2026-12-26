package goalmedia

import (
	"bytes"
	"encoding/binary"
	"errors"
	"math"
)

// Three short calibration signals, not speech. Analysis accepts only the
// independently acquired, normalized mono recording of a single playback.
const rate = 16000
const window = rate / 10

var frequencies = [3]float64{670, 1030, 1430}

func tone(index int) []byte {
	n := rate * 6 / 10
	data := make([]byte, 44+2*n)
	copy(data, "RIFF")
	put := func(offset, value int) { binary.LittleEndian.PutUint32(data[offset:], uint32(value)) }
	put(4, len(data)-8)
	copy(data[8:], "WAVEfmt ")
	put(16, 16)
	put(20, 0x10001)
	put(24, rate)
	put(28, rate*2)
	put(32, 0x100002)
	copy(data[36:], "data")
	put(40, n*2)
	for i := 0; i < n; i++ {
		fade := min(1, float64(min(i, n-i))/160)
		v := int16(10000 * fade * math.Sin(2*math.Pi*frequencies[index]*float64(i)/rate))
		binary.LittleEndian.PutUint16(data[44+2*i:], uint16(v))
	}
	return data
}

type Playback struct {
	Playing    bool   `json:"playing,omitempty"`
	Audible    bool   `json:"audible,omitempty"`
	Markers    string `json:"markers"`
	DurationMs int    `json:"durationMs"`
	Verified   bool   `json:"verified"`
}

func VerifyPlayback(data []byte) (Playback, error) {
	var result Playback
	if len(data) < 44 || len(data) > rate*2*120+44 || len(data)%2 != 0 || !bytes.Equal(data[:4], []byte("RIFF")) ||
		!bytes.Equal(data[8:40], tone(0)[8:40]) || int(binary.LittleEndian.Uint32(data[40:])) != len(data)-44 ||
		int(binary.LittleEndian.Uint32(data[4:])) != len(data)-8 {
		return result, errors.New("需要 16 kHz 单声道 PCM WAV")
	}
	result.DurationMs = (len(data) - 44) * 500 / rate
	last, consecutive, gap := -1, 0, 0
	for pos := 44; pos+2*window <= len(data); pos += 2 * window {
		samples := data[pos : pos+2*window]
		var energy int64
		for j := 0; j < len(samples); j += 2 {
			sample := int64(int16(binary.LittleEndian.Uint16(samples[j:])))
			energy += sample * sample
		}
		if energy > window*350*350 {
			result.Audible = true
		}
		index := identify(samples)
		if index < 0 {
			gap++
			if gap >= 3 {
				last = -1
				consecutive = 0
			}
			continue
		}
		gap = 0
		if index != last {
			last = index
			consecutive = 0
		}
		consecutive++
		if consecutive == 2 {
			result.Markers += string("ABC"[index])
		}
	}
	result.Verified = result.Markers == "AC"
	return result, nil
}

func identify(samples []byte) int {
	var energy float64
	var real, imag [3]float64
	for i := 0; i < window; i++ {
		v := float64(int16(binary.LittleEndian.Uint16(samples[i*2:])))
		energy += v * v
		for j, f := range frequencies {
			phase := 2 * math.Pi * f * float64(i) / rate
			real[j] += v * math.Cos(phase)
			imag[j] += v * math.Sin(phase)
		}
	}
	if energy < window*100*100 {
		return -1
	}
	for i := range real {
		if 2*(real[i]*real[i]+imag[i]*imag[i]) > 0.55*window*energy {
			return i
		}
	}
	return -1
}
