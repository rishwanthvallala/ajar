// Any of the workers: what it is given comes first, and then it is that one for good.
onmessage = ({ data }) => { onmessage = null; self.given = data; importScripts(`${data.kind}.js`); };
