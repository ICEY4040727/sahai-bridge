/*
 * kilo-env-read.c — sahai AUTO-TAKEOVER 原生辅助程序（Windows）。
 *
 * 用途：读取**另一个正在运行的进程**的环境块（environment block），
 *       并打印匹配 `KEY=VALUE` 的行。sahai 后端借此从本地 Ki1o Code
 *       `serve` 进程中取出临时 Basic-auth 密码 KILO_SERVER_PASSWORD，
 *       无需人工输入。
 *
 * 原理：通过 PEB → RTL_USER_PROCESS_PARAMETERS → Environment 定位目标进程
 *       环境块内存，逐页（PAGE_SIZE = 4KB）ReadProcessMemory 读取，
 *       直到遇到双 NULL 终止符。注意：单次大块（>4KB）ReadProcessMemory
 *       会返回 0 字节，因此必须按 4KB 分页读取（见 readEnv）。
 *
 * 用法：
 *   kilo-env-read-win.exe <pid> [prefix]
 *   例：kilo-env-read-win.exe 64076 KILO_SERVER_PASSWORD
 *       → 打印 KILO_SERVER_PASSWORD=<64hex>
 *   若给出 prefix，则只打印以该前缀开头的变量；否则打印全部。
 *
 * 构建（mingw-w64 gcc，Windows）：
 *   gcc -O2 -Wall kilo-env-read.c -o kilo-env-read-win.exe
 *   （gcc 需在 PATH 中；示例命令不含任何本机绝对路径。）
 *
 * TODO：当前仅实现 Windows。Linux 可直接读 /proc/<pid>/environ，
 *       macOS 可用 sysctl(KERN_PROCARGS2) 或 proc_pidinfo，后续补充跨平台分支。
 *
 * 平台：仅 Windows。非 Windows 下由 TypeScript 侧跳过调用（见 kilo-discovery.ts）。
 */
#include <windows.h>
#include <winternl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

typedef NTSTATUS (NTAPI *PNtQueryInformationProcess)(HANDLE, PROCESSINFOCLASS, PVOID, ULONG, PULONG);
typedef struct _MY_PBI { PVOID r1; PVOID PebBaseAddress; PVOID r2[2]; ULONG_PTR pid; PVOID r3; } MY_PBI;

static int g_ptrSize = 8;
static PVOID readPtrAt(HANDLE h, PVOID base, SIZE_T off) {
    PVOID v = NULL; SIZE_T rd = 0;
    if (!ReadProcessMemory(h, (BYTE*)base + off, &v, g_ptrSize, &rd) || rd != g_ptrSize) return NULL;
    return v;
}

static int readEnv(HANDLE h, PVOID envPtr, const wchar_t *filter) {
    SIZE_T chunk = 4096;
    SIZE_T cap = 8 * 1024 * 1024;
    wchar_t *buf = (wchar_t *)malloc(cap);
    SIZE_T total = 0;
    while (total + chunk <= cap) {
        SIZE_T rd = 0;
        if (!ReadProcessMemory(h, (BYTE*)envPtr + total, (BYTE*)buf + total, chunk, &rd)) {
            if (rd == 0) break;
        }
        total += rd;
        if (total >= 4) {
            wchar_t *e = buf + (total / 2) - 2;
            if (e[0] == 0 && e[1] == 0) break; // double-null terminator
        }
        if (rd < chunk) break; // hit unmapped boundary
    }
    fprintf(stderr, "total_read=%zu bytes\n", (size_t)total);
    int found = 0;
    wchar_t *p = buf;
    while ((BYTE*)p < (BYTE*)buf + total && *p) {
        if (!filter[0] || _wcsnicmp(p, filter, wcslen(filter)) == 0) {
            int n = WideCharToMultiByte(CP_UTF8, 0, p, -1, NULL, 0, NULL, NULL);
            char *o = (char *)malloc(n);
            WideCharToMultiByte(CP_UTF8, 0, p, -1, o, n, NULL, NULL);
            printf("%s\n", o);
            free(o);
            found++;
        }
        p += wcslen(p) + 1;
    }
    free(buf);
    return found;
}

int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "usage: %s <pid> [filter]\n", argv[0]); return 1; }
    DWORD pid = (DWORD)strtoul(argv[1], NULL, 10);
    wchar_t filter[512] = {0};
    if (argc > 2) MultiByteToWideChar(CP_ACP, 0, argv[2], -1, filter, 512);

    HANDLE h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, pid);
    if (!h) { fprintf(stderr, "OpenProcess failed %lu\n", GetLastError()); return 2; }
    BOOL wow = FALSE; IsWow64Process(h, &wow); g_ptrSize = wow ? 4 : 8;

    HMODULE ntdll = GetModuleHandleA("ntdll");
    PNtQueryInformationProcess NtQIP = (PNtQueryInformationProcess)GetProcAddress(ntdll, "NtQueryInformationProcess");
    MY_PBI pbi; memset(&pbi, 0, sizeof(pbi));
    NtQIP(h, ProcessBasicInformation, &pbi, sizeof(pbi), NULL);
    PVOID params = readPtrAt(h, pbi.PebBaseAddress, wow ? 0x10 : 0x20);
    if (!params) { fprintf(stderr, "params read failed\n"); CloseHandle(h); return 5; }
    PVOID envPtr = readPtrAt(h, params, wow ? 0x48 : 0x80);
    if (!envPtr) { fprintf(stderr, "envPtr read failed\n"); CloseHandle(h); return 6; }

    int found = readEnv(h, envPtr, filter);
    fprintf(stderr, "found=%d\n", found);
    CloseHandle(h);
    return 0;
}
