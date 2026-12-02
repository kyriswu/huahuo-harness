package runner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"image"
	"image/png"
)

const evidenceBytes = 2 << 20

const sceneGrid, tileDigestBytes = 7, 8

// A step-local comparison for deciding whether a new model opinion is useful.
// Store only scoped hashes. These observations never authorize a device action.
type recoveryScene struct {
	Context string `json:"context"`
	Tiles   []byte `json:"tiles"`
}

func (s recoveryScene) valid() bool {
	return len(s.Tiles) == sceneGrid*sceneGrid*tileDigestBytes && hardwareHash.MatchString(s.Context)
}

func newRecoveryScene(encoded []byte, contextKey string) (recoveryScene, error) {
	var scene recoveryScene
	if len(encoded) > evidenceBytes || contextKey == "" {
		return scene, errors.New("invalid recovery scene")
	}
	config, err := png.DecodeConfig(bytes.NewReader(encoded))
	if err != nil || config.Width > 4096 || config.Height > 4096 {
		return scene, errors.New("invalid recovery image dimensions")
	}
	img, err := png.Decode(bytes.NewReader(encoded))
	if err != nil {
		return scene, err
	}
	var size [8]byte
	binary.BigEndian.PutUint32(size[:4], uint32(config.Width))
	binary.BigEndian.PutUint32(size[4:], uint32(config.Height))
	key := sha256.New()
	key.Write([]byte("recovery-scene-v1"))
	key.Write(size[:])
	key.Write([]byte(contextKey))
	salt := key.Sum(nil)
	scope := sha256.Sum256(salt)
	scene.Context = hex.EncodeToString(scope[:])
	scene.Tiles = make([]byte, 0, sceneGrid*sceneGrid*tileDigestBytes)

	// Sample the same app-body region as the pre-tap check. Hash many color
	// samples together so the journal contains no thumbnail or color channels.
	top, bodyHeight := recoveryBody(config.Height)
	const samples = 16
	var tile [sha256.Size + 1 + samples*samples*3]byte
	copy(tile[:], salt)
	for i := range sceneGrid * sceneGrid {
		tile[sha256.Size] = byte(i)
		pos := sha256.Size + 1
		for y := range samples {
			row := top + (2*((i/sceneGrid)*samples+y)+1)*bodyHeight/(2*sceneGrid*samples)
			for x := range samples {
				col := (2*((i%sceneGrid)*samples+x) + 1) * config.Width / (2 * sceneGrid * samples)
				r, g, b, _ := img.At(col, row).RGBA()
				tile[pos], tile[pos+1], tile[pos+2] = byte(r>>8), byte(g>>8), byte(b>>8)
				pos += 3
			}
		}
		digest := sha256.Sum256(tile[:])
		scene.Tiles = append(scene.Tiles, digest[:tileDigestBytes]...)
	}
	return scene, nil
}

func recoveryBody(height int) (top, bodyHeight int) {
	top = height / 10
	return top, height - top - height/16
}

// changedTiles returns a bounding box in the sampling grid. Incompatible
// scenes count as completely changed; an empty box means the body is identical.
func (s recoveryScene) changedTiles(other recoveryScene) image.Rectangle {
	full := image.Rect(0, 0, sceneGrid, sceneGrid)
	if !s.valid() || !other.valid() || s.Context != other.Context {
		return full
	}
	var changed image.Rectangle
	for i := range sceneGrid * sceneGrid {
		start, end := i*tileDigestBytes, (i+1)*tileDigestBytes
		if !bytes.Equal(s.Tiles[start:end], other.Tiles[start:end]) {
			x, y := i%sceneGrid, i/sceneGrid
			changed = changed.Union(image.Rect(x, y, x+1, y+1))
		}
	}
	return changed
}

type sceneMatch uint8

const (
	newScene sceneMatch = iota
	knownScene
	confirmLocalChange
)

// One localized difference can be either a spinner or a newly appeared control.
// Only motion confined to the same small area in two samples is considered known.
func matchRecoveryScene(seen []recoveryScene, current recoveryScene, first *recoveryScene) sceneMatch {
	result := newScene
	for _, previous := range seen {
		changed := previous.changedTiles(current)
		if changed.Empty() {
			return knownScene
		}
		if first != nil {
			if first.changedTiles(current).Empty() {
				continue // The new control is stable. Allow the model to see it.
			}
			changed = changed.Union(previous.changedTiles(*first))
		}
		if changed.Dx() <= 2 && changed.Dy() <= 2 {
			if first != nil {
				return knownScene
			}
			result = confirmLocalChange
		}
	}
	return result
}

func scopedScreenshot(ctx context.Context, session Session, app string) ([]byte, error) {
	return captureScoped(ctx, session, func(ctx context.Context) error {
		return verifyForeground(ctx, session, app)
	})
}

func captureScoped(ctx context.Context, session Session, check func(context.Context) error) ([]byte, error) {
	if err := check(ctx); err != nil {
		return nil, err
	}
	raw, err := session.Screenshot(ctx)
	if err != nil {
		return nil, err
	}
	if err := check(ctx); err != nil {
		return nil, err
	}
	return compactPNG(raw)
}

func compactPNG(raw []byte) ([]byte, error) {
	unusable := errors.New("device screenshot exceeds the evidence budget")
	size, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || size.Width <= 0 || size.Height <= 0 || size.Width > 4096 || size.Height > 4096 {
		return nil, unusable
	}
	if len(raw) <= evidenceBytes {
		return raw, nil
	}
	source, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	for _, edge := range []int{1440, 1080, 720} {
		largest := max(size.Width, size.Height)
		width := max(1, size.Width*min(edge, largest)/largest)
		height := max(1, size.Height*min(edge, largest)/largest)
		reduced := image.NewRGBA(image.Rect(0, 0, width, height))
		for y := range height {
			for x := range width {
				reduced.Set(x, y, source.At(x*size.Width/width, y*size.Height/height))
			}
		}
		var out bytes.Buffer
		encoder := png.Encoder{CompressionLevel: png.BestSpeed}
		if err := encoder.Encode(&out, reduced); err != nil {
			return nil, err
		}
		if out.Len() <= evidenceBytes {
			return out.Bytes(), nil
		}
	}
	return nil, unusable
}

// Compare the app body just before a model-directed tap. Ignore status/navigation
// bars and tolerate local highlights, clocks and small animations.
func sameRecoveryView(a, b []byte) bool {
	if len(a) == 0 || len(b) == 0 {
		return false
	}
	if bytes.Equal(a, b) {
		return true
	}
	const nx, ny = 32, 40
	type sample struct {
		width, height int
		colors        [nx * ny][3]int
	}
	read := func(data []byte) (sample, error) {
		var s sample
		img, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			return s, err
		}
		bounds := img.Bounds()
		s.width, s.height = bounds.Dx(), bounds.Dy()
		top, bodyHeight := recoveryBody(s.height)
		for y := range ny {
			row := bounds.Min.Y + top + (2*y+1)*bodyHeight/(2*ny)
			for x := range nx {
				col := bounds.Min.X + (2*x+1)*s.width/(2*nx)
				r, g, b, _ := img.At(col, row).RGBA()
				s.colors[y*nx+x] = [3]int{int(r >> 8), int(g >> 8), int(b >> 8)}
			}
		}
		return s, nil
	}
	left, err := read(a)
	if err != nil {
		return false
	}
	right, err := read(b)
	if err != nil || left.width != right.width || left.height != right.height {
		return false
	}
	changed := 0
	for i, cell := range left.colors {
		for c, v := range cell {
			delta := right.colors[i][c] - v
			if delta < -28 || delta > 28 {
				changed++
				break
			}
		}
	}
	return changed*100 <= 2*nx*ny
}
