// Match the resolved aarch64/Linux/musl predicate in build.zig. An explicit
// Linux target without an ABI defaults to musl in Zig; native Linux setup
// instead resolves to an explicit GNU target and must remain serial.
export function linuxMuslTarget(target) {
  const match = /^(aarch64|x86_64)-linux(?:\.\d+\.\d+(?:\.\d+)?(?:\.\.\.\d+\.\d+(?:\.\d+)?)?)?(?:-musl)?$/.exec(target);
  return match ? { arch: match[1], directoryName: `${match[1]}-linux` } : null;
}

export function libsaisBackend(target) {
  const linux = linuxMuslTarget(target);
  return linux?.arch === 'aarch64'
    ? { name: 'openmp', runtimeTarget: target, runtimeDirectory: `vendors/openmp/${linux.directoryName}` }
    : { name: 'serial' };
}
