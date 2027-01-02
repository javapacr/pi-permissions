// Runs a listener the way an event from pi-subagents does: with a file of the package on the call stack.
export const emit = (listener: (data: unknown) => void, data: unknown) => listener(data);
