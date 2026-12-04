import { fork } from 'node:child_process';
import { join } from 'node:path';
import { ASYNC_SERVICE_TIMEOUT_MS } from './service-client.mjs';

export function startMachineApproval(consumer, request) {
  const child = fork(join(consumer, 'service/machine-approval.mjs'), [], {
    cwd: consumer, execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });

  async function close() {
    if (child.connected) {
      child.ref();
      child.disconnect();
    }
    await exited;
  }

  function call(input) {
    return new Promise(resolve => {
      if (!child.connected) return resolve(null);
      child.ref();
      child.channel?.ref();
      const timer = setTimeout(() => { child.kill(); settle(null); }, ASYNC_SERVICE_TIMEOUT_MS);
      function settle(answer) {
        clearTimeout(timer);
        child.off('message', settle);
        child.off('exit', stop);
        child.off('error', stop);
        resolve(answer);
      }
      const stop = () => settle(null);
      child.once('message', settle);
      child.once('exit', stop);
      child.once('error', stop);
      child.send(input, error => { if (error) stop(); });
    });
  }

  return {
    prepared: call(request).then(answer => {
      if (answer?.prepared?.handle && child.connected) {
        child.unref();
        child.channel?.unref();
      }
      return answer;
    }),
    async apply(reviewDigest) {
      const answer = await call({ reviewDigest });
      await exited;
      return answer?.result;
    },
    close,
  };
}
