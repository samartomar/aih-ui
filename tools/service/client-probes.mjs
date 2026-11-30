/** Whether the operator allows this host to start installed clients so their plugins can be read. Off by default. */
export const clientProbesAllowed = (env = process.env) => env.AIH_CLIENT_PROBES === '1';

export const clientProbesOff = { status: 'unavailable', code: 'CLIENT_PROBES_OFF',
  reason: 'This host does not start installed clients. Its operator can allow it with AIH_CLIENT_PROBES=1.' };
