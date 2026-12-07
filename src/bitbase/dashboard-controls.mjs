export function bitbaseControls({ status, busy }, { restarting, saving }) {
  const available = !restarting && !saving;
  const configurable = available && (status === 'off' || status === 'live' || (status === 'halted' && !busy));
  return {
    canRestartProject: configurable,
    canChangeControls: configurable,
    canStart: available && status === 'off',
    canStop: !restarting && (status === 'live' || status === 'starting'),
  };
}
