import { createFileTools, getFileToolDefinitions, fileToolError, fileToolInstructions, fileToolGuide, fileToolGuideTopics, fileToolSkills } from '@functional-systems/memdrive';
import type { FileActor, FileToolCheckpoint, FileToolGuideTopic, FileToolSkill, FileDrive, FileToolDefinition, FileToolErrorResult, FileToolName, FileToolReadBatch, FileToolReadPage, FileTools } from '@functional-systems/memdrive';

export async function toolConsumer(drive: FileDrive, name: string, input: unknown) {
    const names: readonly FileToolName[] = ['guide', 'read', 'tree', 'list', 'search', 'findText', 'write'];
    // @ts-expect-error Publication tools are removed.
    const removed: FileToolName = 'merge';
    // @ts-expect-error Ref and rollback tools are removed; hosts use the SDK directly.
    const removedRef: FileToolName = 'rollback';
    void removed; void removedRef;
    const tools: FileTools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: names });
    let turn = 0;
    const checkpoint: FileToolCheckpoint = () => ({ name: `turn-${++turn}` });
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], checkpoint });
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], checkpoint: async () => ({ name: 'turn-async' }) });
    // @ts-expect-error The hook returns a checkpoint name object.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], checkpoint: () => 'turn' });
    // The host names the actor and clock of every write tool call.
    const actor: FileActor = { user: 'user-1', agent: 'assistant' };
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], checkpoint, actor, now: () => new Date() });
    // @ts-expect-error now returns a Date.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], now: () => '2026-01-01T00:00:00.000Z' });
    // @ts-expect-error An actor names a user or an agent.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], actor: { team: 'core' } });
    // @ts-expect-error An actor names at least one of a user and an agent.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], actor: {} });
    // A host offering write names the user's IANA time zone, in which records are dated, and the agent's display name on
    // note lines; a read-only host need not.
    createFileTools({ timeZone: 'Europe/Berlin', agentName: 'Claude', drive, tools: ['write'], now: () => new Date() });
    // @ts-expect-error The agent name is a display name string.
    createFileTools({ timeZone: 'UTC', agentName: { agent: 'Claude' }, drive, tools: ['write'] });
    createFileTools({ drive, tools: ['read'] });
    // @ts-expect-error The time zone is a name.
    createFileTools({ timeZone: 9, drive, tools: ['write'] });
    // The host can change or disable the result limit of read and search.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read'], resultLimit: 25000 });
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read'], resultLimit: false });
    // @ts-expect-error The limit is a number of bytes or false.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read'], resultLimit: true });
    // A read-only host can read the latest checkpoint; a host with the hook always does.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'search'], readLatestCheckpoint: true });
    // @ts-expect-error The opt-in only turns latest reads on.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read'], readLatestCheckpoint: false });
    // A paths batch is an object of files; cut pages carry a notice and a next without at.
    const batch = await tools.execute('read', { paths: ['/a.md'] }) as FileToolReadBatch;
    const unread: string[] | undefined = batch.unread;
    const first = batch.files[0];
    const page = first !== undefined && 'range' in first ? first as FileToolReadPage : undefined;
    const notice: string | undefined = page?.notice;
    const offset: number | undefined = page?.next?.offset;
    // @ts-expect-error Tool pages have no view selector.
    void page?.next?.at;
    // @ts-expect-error A tool page never carries a version.
    void page?.version;
    const versions = batch.files.map(file => 'range' in file ? undefined : file.version);
    void versions;
    void unread; void notice; void offset;
    const definitions: readonly FileToolDefinition[] = tools.definitions;
    const fixedDefinitions: readonly FileToolDefinition[] = getFileToolDefinitions({ tools: names });
    // @ts-expect-error Definition lookup has no drive.
    getFileToolDefinitions({ tools: names, drive });
    // @ts-expect-error Catalogs are immutable.
    fixedDefinitions.push(definitions[0]!);
    // @ts-expect-error Definition lookup takes no embedding mode.
    getFileToolDefinitions({ embeddingMode: 'managed', tools: names });
    const schemaType: 'object' = definitions[0]!.inputSchema.type;
    const guideVersion: string = fileToolGuide.version;
    const instructions: string = fileToolInstructions;
    const topic: FileToolGuideTopic = fileToolGuide.topics[0]!.topic;
    const topicContent: string = fileToolGuideTopics[topic].content;
    // @ts-expect-error The guide catalog is immutable.
    fileToolGuideTopics.editing.content = '';
    // @ts-expect-error Unknown guide topics are not part of the catalog.
    const unknownTopic: FileToolGuideTopic = 'unknown';
    void unknownTopic;
    const skill: FileToolSkill = fileToolGuide.skills[0]!.topic;
    const skillContent: string = fileToolSkills[skill].content;
    const tidyTopic: 'tidy-drive' = fileToolSkills['tidy-drive'].topic;
    // @ts-expect-error The skill catalog is immutable.
    fileToolSkills['tidy-drive'].content = '';
    // @ts-expect-error A reference topic is not a skill.
    const notSkill: FileToolSkill = 'editing';
    // @ts-expect-error A skill is not a reference topic.
    const notTopic: FileToolGuideTopic = 'tidy-drive';
    void notSkill;
    void notTopic;
    const error: FileToolErrorResult = fileToolError(new Error('failure'));
    // @ts-expect-error A host must explicitly select permitted tools.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive });
    // @ts-expect-error Recovery is a host operation, not an agent tool.
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['recover'] });
    // @ts-expect-error Tool definitions are immutable.
    tools.definitions.push(definitions[0]!);
    await tools.execute(name, input, { signal: new AbortController().signal });
    return { schemaType, guideVersion, instructions, topicContent, skillContent, tidyTopic, error };
}

// @ts-expect-error Ref creation returns the SDK result; there is no separate tool ref type.
export type RemovedRefResult = import('@functional-systems/memdrive').FileToolRefResult;
