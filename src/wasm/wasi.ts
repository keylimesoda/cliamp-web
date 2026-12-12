/**
 * Minimal, locked-down wasi_snapshot_preview1 shim for Go `wasip1` reactors
 * and Rust WASI modules. Matches upstream wazero's sandbox:
 * - No preopened directories, no env vars, no CLI args, no terminal.
 * - Real cryptographic random (`crypto.getRandomValues`) and clocks.
 * - stdout/stderr captured into a log callback.
 */

const ERRNO_SUCCESS = 0;
const ERRNO_BADF = 8;
const ERRNO_INVAL = 28;
const ERRNO_NOSYS = 52;

const CLOCKID_REALTIME = 0;
const CLOCKID_MONOTONIC = 1;

const decoder = new TextDecoder("utf-8");

export interface WasiOptions {
  getMemory: () => WebAssembly.Memory;
  onLog?: (stream: "stdout" | "stderr", text: string) => void;
}

export function createWasiImports({ getMemory, onLog }: WasiOptions): Record<string, WebAssembly.ImportValue> {
  const view = () => new DataView(getMemory().buffer);
  const bytes = () => new Uint8Array(getMemory().buffer);

  return {
    args_sizes_get(argcPtr: number, argvBufSizePtr: number): number {
      const v = view();
      v.setUint32(argcPtr, 0, true);
      v.setUint32(argvBufSizePtr, 0, true);
      return ERRNO_SUCCESS;
    },
    args_get(_argv: number, _argvBuf: number): number {
      return ERRNO_SUCCESS;
    },
    environ_sizes_get(countPtr: number, bufSizePtr: number): number {
      const v = view();
      v.setUint32(countPtr, 0, true);
      v.setUint32(bufSizePtr, 0, true);
      return ERRNO_SUCCESS;
    },
    environ_get(_environ: number, _environBuf: number): number {
      return ERRNO_SUCCESS;
    },
    clock_res_get(clockId: number, resPtr: number): number {
      if (clockId !== CLOCKID_REALTIME && clockId !== CLOCKID_MONOTONIC) return ERRNO_INVAL;
      view().setBigUint64(resPtr, 1_000n, true);
      return ERRNO_SUCCESS;
    },
    clock_time_get(clockId: number, _precision: bigint, timePtr: number): number {
      let ns: bigint;
      if (clockId === CLOCKID_REALTIME) {
        ns = BigInt(Date.now()) * 1_000_000n;
      } else if (clockId === CLOCKID_MONOTONIC) {
        const ms = typeof performance !== "undefined" ? performance.now() : Date.now();
        ns = BigInt(Math.floor(ms * 1_000_000));
      } else {
        return ERRNO_INVAL;
      }
      view().setBigUint64(timePtr, ns, true);
      return ERRNO_SUCCESS;
    },
    random_get(bufPtr: number, bufLen: number): number {
      const mem = bytes();
      const slice = mem.subarray(bufPtr, bufPtr + bufLen);
      // crypto.getRandomValues caps at 65536 bytes per call.
      for (let off = 0; off < slice.length; off += 65536) {
        crypto.getRandomValues(slice.subarray(off, Math.min(slice.length, off + 65536)));
      }
      return ERRNO_SUCCESS;
    },
    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      if (fd !== 1 && fd !== 2) return ERRNO_BADF;
      const v = view();
      const mem = bytes();
      let written = 0;
      let text = "";
      for (let i = 0; i < iovsLen; i++) {
        const ptr = v.getUint32(iovsPtr + i * 8, true);
        const len = v.getUint32(iovsPtr + i * 8 + 4, true);
        if (len > 0) {
          text += decoder.decode(mem.subarray(ptr, ptr + len));
          written += len;
        }
      }
      v.setUint32(nwrittenPtr, written, true);
      if (text && onLog) onLog(fd === 1 ? "stdout" : "stderr", text);
      return ERRNO_SUCCESS;
    },
    fd_fdstat_get(fd: number, statPtr: number): number {
      if (fd > 2) return ERRNO_BADF;
      const v = view();
      // filetype = CHARACTER_DEVICE (2), flags = 0, rights = 0
      v.setUint8(statPtr, 2);
      v.setUint16(statPtr + 2, 0, true);
      v.setBigUint64(statPtr + 8, 0n, true);
      v.setBigUint64(statPtr + 16, 0n, true);
      return ERRNO_SUCCESS;
    },
    fd_fdstat_set_flags(_fd: number, _flags: number): number {
      return ERRNO_SUCCESS;
    },
    fd_prestat_get(_fd: number, _bufPtr: number): number {
      return ERRNO_BADF;
    },
    fd_prestat_dir_name(_fd: number, _pathPtr: number, _pathLen: number): number {
      return ERRNO_BADF;
    },
    fd_close(_fd: number): number {
      return ERRNO_BADF;
    },
    fd_read(_fd: number, _iovs: number, _iovsLen: number, nreadPtr: number): number {
      view().setUint32(nreadPtr, 0, true);
      return ERRNO_BADF;
    },
    fd_seek(_fd: number, _offset: bigint, _whence: number, _newOffsetPtr: number): number {
      return ERRNO_BADF;
    },
    poll_oneoff(inPtr: number, outPtr: number, nsubscriptions: number, neventsPtr: number): number {
      const v = view();
      // Return immediate clock event completions without blocking the thread.
      let count = 0;
      for (let i = 0; i < nsubscriptions; i++) {
        const subOff = inPtr + i * 48;
        const userdata = v.getBigUint64(subOff, true);
        const type = v.getUint8(subOff + 8);
        const evOff = outPtr + count * 32;
        v.setBigUint64(evOff, userdata, true);
        v.setUint16(evOff + 8, ERRNO_SUCCESS, true);
        v.setUint8(evOff + 10, type);
        count++;
      }
      v.setUint32(neventsPtr, count, true);
      return ERRNO_SUCCESS;
    },
    sched_yield(): number {
      return ERRNO_SUCCESS;
    },
    proc_exit(code: number): never {
      throw new Error(`WASI proc_exit(${code})`);
    },
    fd_readdir(): number { return ERRNO_BADF; },
    fd_filestat_get(): number { return ERRNO_BADF; },
    fd_filestat_set_size(): number { return ERRNO_NOSYS; },
    fd_filestat_set_times(): number { return ERRNO_NOSYS; },
    fd_advise(): number { return ERRNO_NOSYS; },
    fd_allocate(): number { return ERRNO_NOSYS; },
    fd_datasync(): number { return ERRNO_NOSYS; },
    fd_pread(): number { return ERRNO_BADF; },
    fd_pwrite(): number { return ERRNO_BADF; },
    fd_renumber(): number { return ERRNO_NOSYS; },
    fd_sync(): number { return ERRNO_NOSYS; },
    fd_tell(): number { return ERRNO_BADF; },
    path_create_directory(): number { return ERRNO_NOSYS; },
    path_filestat_get(): number { return ERRNO_NOSYS; },
    path_filestat_set_times(): number { return ERRNO_NOSYS; },
    path_link(): number { return ERRNO_NOSYS; },
    path_open(): number { return ERRNO_NOSYS; },
    path_readlink(): number { return ERRNO_NOSYS; },
    path_remove_directory(): number { return ERRNO_NOSYS; },
    path_rename(): number { return ERRNO_NOSYS; },
    path_symlink(): number { return ERRNO_NOSYS; },
    path_unlink_file(): number { return ERRNO_NOSYS; },
    sock_accept(): number { return ERRNO_NOSYS; },
    sock_recv(): number { return ERRNO_NOSYS; },
    sock_send(): number { return ERRNO_NOSYS; },
    sock_shutdown(): number { return ERRNO_NOSYS; },
  };
}
