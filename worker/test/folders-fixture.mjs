import { FolderQueue } from "../src/index.ts";

const namespaces = new WeakMap();
export function folders(bucket) {
  if (!bucket) return;
  if (!namespaces.has(bucket)) {
    const queues = new Map(), states = new Map();
    namespaces.set(bucket, {
      getByName(root) {
        if (!states.has(root)) {
          const state = new Map();
          states.set(root, { get:k=>state.get(k), put:(k,v)=>state.set(k,v), delete:k=>state.delete(k), setAlarm(){} });
        }
        if (!queues.has(root)) queues.set(root,new FolderQueue(bucket,states.get(root)));
        return queues.get(root);
      },
      restart() { queues.clear(); },
    });
  }
  return namespaces.get(bucket);
}
