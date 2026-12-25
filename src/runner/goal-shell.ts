import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';

// Only the Android adapter calls this session. No shell access is exposed to the model.
export class GoalShell {
  private readonly process: ChildProcessWithoutNullStreams;
  private pending?: { marker: string; output: string; resolve: (value: Buffer) => void; reject: (error: Error) => void };
  private closed = false;

  constructor(serial: string, signal: AbortSignal) {
    this.process = spawn('adb', ['-s', serial, 'shell', '-T'], { signal });
    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', (chunk: string) => this.receive(chunk));
    this.process.stderr.resume();
    this.process.on('error', () => this.close());
    this.process.stdin.on('error', () => this.close());
    this.process.on('exit', () => this.close());
  }

  private receive(chunk: string) {
    const job = this.pending;
    if (!job) return;
    job.output += chunk;
    if (job.output.length > 10_000_000) return this.close();
    const index = job.output.indexOf(job.marker);
    if (index < 0) return;
    const status = /^(\d+)\r?\n/.exec(job.output.slice(index + job.marker.length));
    if (!status) return;
    this.pending = undefined;
    if (status[1] !== '0') job.reject(new Error('设备命令失败。'));
    else job.resolve(Buffer.from(job.output.slice(0, index)));
  }

  async run(args: string[]) {
    if (this.closed || this.pending) throw new Error('设备会话已关闭或正在操作。');
    if (!args.every(value => /^[a-zA-Z0-9_./:-]+$/.test(value))) throw new Error('不支持的设备参数。');
    const marker = '__GOAL_' + randomBytes(12).toString('hex') + '_';
    const timer = setTimeout(() => this.close(), 12_000);
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        this.pending = { marker, output: '', resolve, reject };
        this.process.stdin.write(args.join(' ') + '; printf "' + marker + '%s\\n" "$?"\n');
      });
    } finally {
      clearTimeout(timer);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pending?.reject(new Error('设备连接中断或执行超时。'));
    this.pending = undefined;
    this.process.stdin.destroy();
    this.process.kill();
  }
}
