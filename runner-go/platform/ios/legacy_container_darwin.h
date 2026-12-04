#include <stdint.h>
#include <stddef.h>
int hwOpenContainer(const char *udid, const char *bundle, void **container);
int hwOpenFile(void *container, const char *path, uint64_t mode, uint64_t *file);
int hwWriteFile(void *container, uint64_t file, const void *data, size_t count);
int hwReadFile(void *container, uint64_t file, void *data, size_t *count);
int hwCloseFile(void *container, uint64_t file);
int hwRename(void *container, const char *from, const char *to);
int hwRemove(void *container, const char *path);
void hwCloseContainer(void *container);
