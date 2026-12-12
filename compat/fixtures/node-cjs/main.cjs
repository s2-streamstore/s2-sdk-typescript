const sdk = require("@s2-dev/streamstore");

import("./smoke.mjs")
	.then(({ optionsFromEnv, smoke }) => smoke(sdk, optionsFromEnv(process.env)))
	.then(console.log, (error) => {
		console.error(error);
		process.exit(1);
	});
