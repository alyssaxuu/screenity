// Resolves { timedOut: false, value } when the promise settles in time,
// { timedOut: true } otherwise. A rejection still rejects.
export const settleWithin = (promise, ms, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) =>
  new Promise((resolve, reject) => {
    const timer = setTimer(() => resolve({ timedOut: true }), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimer(timer);
        resolve({ timedOut: false, value });
      },
      (err) => {
        clearTimer(timer);
        reject(err);
      },
    );
  });
