// The kernel's worker: what it is given comes first, and it is never done.
onmessage = ({ data }) => { onmessage = null; self.given = data; importScripts("linux.js"); };
