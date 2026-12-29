import { transportErrors } from './errors/transport';
import { yxErrors } from './errors/yx';
import { AppError } from './errors';
import { fields, record, string } from './commandFields';
import { imageSource } from './images';

export type RequirementTarget = {
  workspaceId: string;
  serial: string;
  branch: string;
  directory: string;
  expectedProjectPath: string;
};
export const sidecarNames = {
  comments: '评论.md',
  attachments: '附件清单.md',
  raw: '云效原始数据.json',
} as const;
// Revision hashing must match the Worker's ordered inputs.
export const sidecars = [
  sidecarNames.comments,
  sidecarNames.attachments,
  sidecarNames.raw,
] as const;
/** The Host rechecks the saved binding against the requested number before replacement. */
export function importedRequirement(text: string) {
  try {
    const item = record(record(JSON.parse(text)).workitem);
    const serial = string(item.serialNumber);
    if (!serialPattern.test(serial)) return undefined;
    const link = [item.webUrl, item.url, item.workitemUrl].find(
      (value): value is string =>
        typeof value === 'string' && /^https:\/\/devops\.aliyun\.com\//i.test(value),
    );
    return {
      serial,
      itemId: identifier(item.id),
      subject: string(item.subject),
      ...(link ? { link } : {}),
    };
  } catch {
    return undefined;
  }
}

function revision(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    throw new AppError(transportErrors.invalidInput);
  return value;
}
export function parseUpdatePreview(value: unknown) {
  const data = record(value);
  fields(data, ['subject', 'expectedRevision']);
  return { subject: string(data.subject), expectedRevision: revision(data.expectedRevision) };
}
export function replacementCommand(
  target: RequirementTarget,
  expectedRevision: string,
  documents: { comments: string; attachments: string; raw: string; body: string },
) {
  const { branch, directory, expectedProjectPath, serial } = target;
  return {
    operation: 'replaceRequirement',
    branch,
    directory,
    expectedProjectPath,
    serial,
    expectedRevision: revision(expectedRevision),
    ...documents,
  };
}
export type YunxiaoCommand =
  | { operation: 'readYunxiao' }
  | { operation: 'clearYunxiao'; expectedRevision: string }
  | (({ operation: 'saveYunxiao' } | { operation: 'testYunxiao' }) & {
      org: string;
      project: string;
      token: string;
      expectedRevision: string;
    })
  | { operation: 'lookupRequirement'; workspaceId: string; serial: string }
  | (RequirementTarget & { operation: 'prepareRequirementUpdate' })
  | (RequirementTarget & { operation: 'updateRequirement'; expectedRevision: string })
  | (RequirementTarget & { operation: 'pullRequirement'; subject: string; itemId: string });

export const MAX_YUNXIAO_RESPONSE_BYTES = 8_000_000;
export const MAX_YUNXIAO_ID_CHARS = 128;
export const MAX_YUNXIAO_TOKEN_CHARS = 4096;
const FILE_PART_PREFIX = 'file:';
const attachmentExtensions = new Set([
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'zip',
  'rar',
  '7z',
  'txt',
  'csv',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bin',
  'mp4',
  'json',
]);
export function attachmentPart(extension: string) {
  return FILE_PART_PREFIX + (attachmentExtensions.has(extension) ? extension : 'bin');
}
export const serialPattern = /^[A-Z][A-Z0-9_]{0,39}-[0-9]{1,20}$/;
export function identifier(value: unknown) {
  const id = string(value);
  if (id.length > MAX_YUNXIAO_ID_CHARS || !/^[a-zA-Z0-9_-]+$/.test(id))
    throw new AppError(yxErrors.invalid);
  return id;
}
const remoteOperations = [
  'lookupRequirement',
  'pullRequirement',
  'updateRequirement',
] as const satisfies readonly YunxiaoCommand['operation'][];

export function isRemoteYunxiaoOperation(
  value: unknown,
): value is (typeof remoteOperations)[number] {
  return remoteOperations.some((operation) => operation === value);
}

export function isRequirementOperation(
  value: unknown,
): value is (typeof remoteOperations)[number] | 'prepareRequirementUpdate' {
  return value === 'prepareRequirementUpdate' || isRemoteYunxiaoOperation(value);
}

export function parseYunxiao(input: Record<string, unknown>): YunxiaoCommand | null {
  const { operation } = input;
  if (operation === 'readYunxiao') {
    fields(input, ['operation']);
    return { operation };
  }
  if (operation === 'clearYunxiao') {
    fields(input, ['operation', 'expectedRevision']);
    return { operation, expectedRevision: revision(input.expectedRevision) };
  }
  if (operation === 'saveYunxiao' || operation === 'testYunxiao') {
    fields(input, ['operation', 'org', 'token', 'project', 'expectedRevision']);
    const org = input.org === '' ? '' : identifier(input.org);
    if (
      typeof input.token !== 'string' ||
      input.token.length > MAX_YUNXIAO_TOKEN_CHARS ||
      !/^[!-~]*$/.test(input.token)
    )
      throw new AppError(yxErrors.invalid);
    return {
      operation,
      org,
      project: input.project == null || input.project === '' ? '' : identifier(input.project),
      token: input.token,
      expectedRevision: revision(input.expectedRevision),
    };
  }
  if (!isRequirementOperation(operation)) return null;
  const keys = ['operation', 'workspaceId', 'serial'];
  const workspaceId = string(input.workspaceId),
    serial = string(input.serial);
  if (!serialPattern.test(serial)) throw new AppError(yxErrors.number);
  if (operation === 'lookupRequirement') {
    fields(input, keys);
    return { operation, workspaceId, serial };
  }
  keys.push('branch', 'directory', 'expectedProjectPath');
  const target = {
    workspaceId,
    serial,
    branch: string(input.branch),
    directory: string(input.directory),
    expectedProjectPath: string(input.expectedProjectPath),
  };
  if (operation === 'prepareRequirementUpdate') {
    fields(input, keys);
    return { operation, ...target };
  }
  if (operation === 'updateRequirement') {
    fields(input, [...keys, 'expectedRevision']);
    return { operation, ...target, expectedRevision: revision(input.expectedRevision) };
  }
  fields(input, [...keys, 'subject', 'itemId']);
  return {
    operation,
    ...target,
    subject: string(input.subject),
    itemId: identifier(input.itemId),
  };
}
export function parseYunxiaoStatus(value: unknown) {
  const data = record(value);
  fields(data, ['org', 'configured', 'project', 'revision']);
  if (typeof data.configured !== 'boolean') throw new AppError(transportErrors.invalidResponse);
  return {
    project: data.project === undefined || data.project === '' ? '' : identifier(data.project),
    org: data.org === '' ? '' : identifier(data.org),
    configured: data.configured,
    revision: revision(data.revision),
  };
}
export function parseRequirement(value: unknown) {
  const data = record(value);
  fields(data, ['subject', 'itemId']);
  return { subject: string(data.subject), itemId: identifier(data.itemId) };
}
export function storedPart(value: unknown, part: string, body: string) {
  const data = record(value);
  fields(data, ['kind', 'source']);
  const source = string(data.source);
  const fixed: Record<string, string> = {
    ...sidecarNames,
    body,
  };
  const valid =
    part === 'image'
      ? imageSource.test(source)
      : part.startsWith(FILE_PART_PREFIX)
        ? /^assets\/attachments\/[a-f0-9]{64}\.[a-z0-9]+$/.test(source) &&
          attachmentExtensions.has(part.slice(FILE_PART_PREFIX.length)) &&
          source.endsWith('.' + part.slice(FILE_PART_PREFIX.length))
        : source === fixed[part];
  if (data.kind !== 'requirementStored' || !valid)
    throw new AppError(transportErrors.invalidResponse);
  return source;
}
