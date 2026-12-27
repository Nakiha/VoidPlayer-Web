// Windows child.kill('SIGTERM') forcibly ends the process. Exercise the real
// shutdown listeners via IPC only in the test child. POSIX sends a real signal.
if (process.send) process.once('message', signal => {
  if (signal !== 'SIGTERM' || !process.emit('SIGTERM', 'SIGTERM')) throw new Error('SIGTERM handler missing');
  process.disconnect();
});
