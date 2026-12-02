package ios

import (
	"bytes"
	"io"
	"reflect"
	"testing"
)

func TestNativeErrorCodesExcludeMessageContents(t *testing.T) {
	out := []byte("Error Domain=NSPOSIXErrorDomain Code=61 UserInfo=private-content; Error Domain=NSPOSIXErrorDomain Code=61; Error Domain=NSURLErrorDomain Code=-1009; Error Domain=userSuppliedDomain Code=121; Error Domain=NSMachErrorDomain Code=123456789")
	want := []string{"NSPOSIXErrorDomain:61", "NSURLErrorDomain:-1009"}
	if got := nativeErrorCodes(out); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}
func TestMacLogSampleIsBoundedAcrossWrites(t *testing.T) {
	var b diagnosticBuffer
	src := bytes.Repeat([]byte("log\n"), 17000)
	for range 2 {
		if n, err := io.Copy(&b, bytes.NewReader(src)); err != nil || n != int64(len(src)) {
			t.Fatal(n, err)
		}
	}
	if b.data.Len() != 64<<10 {
		t.Fatal(b.data.Len())
	}
}
