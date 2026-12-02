import type {ProjectInfo} from './project.js';
export declare function resolveHome(home?:string):string;
export declare function resolveHome(options:{home?:string;cwd:string;homeLayout?:'shared'|'per-workspace';detected?:ProjectInfo}):{base:string;home?:string;sharedDir?:string;project?:ProjectInfo};
