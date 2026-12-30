/**
 * src/tools/index.ts —— 插件工具层公共出口（barrel）。
 *
 * 工具实现按域拆分：delete（回收站删除）、dir（目录授权）、services（服务目录与运行记录）、
 * service（wjm_service 工具薄壳）。装配层（index.ts）与各管线按具名导出引用。
 */
export { DELETE_TOOL_LABEL, DELETE_TOOL_NAME, createDeleteTool } from './delete.js'
export type { DeleteToolDeps, DeleteToolResult } from './delete.js'

export { DIR_TOOL_LABEL, DIR_TOOL_NAME, createDirTool } from './dir.js'
export type { DirToolDeps, DirToolResult } from './dir.js'

export { SERVICE_TOOL_LABEL, createServiceTool } from './service.js'
export type { ServiceToolDeps, ServiceToolResult } from './service.js'

export {
  DEFAULT_SERVICES_FILE,
  MAX_SERVICE_DEFINITIONS,
  MAX_SERVICE_RECORDS,
  SERVICE_TOOL_NAME,
  createServiceManager,
  normalizeServiceDefinitions,
  serviceAllowedFor,
} from './services.js'
export type { ServiceDefinition, ServiceManager, ServiceRecord, PublicServiceRecord } from './services.js'
