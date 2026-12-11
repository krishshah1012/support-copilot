import { readConfig } from './config.js';
import { makeApp } from './server.js';

const config=readConfig();
const {app}=await makeApp(config);
await app.listen({port:config.PORT,host:'0.0.0.0'});
for(const event of ['SIGINT','SIGTERM'] as const)process.once(event,()=>{void app.close().catch(()=>{process.exitCode=1;});});
