import { builtInSkills, installBuiltInSkills } from '@functional-systems/memdrive';
import type { BuiltInSkillInstall, BuiltInSkillName, FileDrive, InstallBuiltInSkillsRequest } from '@functional-systems/memdrive';

export async function skillsConsumer(drive: FileDrive) {
    const plain: BuiltInSkillInstall[] = await installBuiltInSkills(drive);
    const request: InstallBuiltInSkillsRequest = { checkpoint: { name: 'skills-1' } };
    const checkpointed = await installBuiltInSkills(drive, request, { signal: new AbortController().signal });
    // @ts-expect-error A checkpoint is given by name.
    const misnamed: InstallBuiltInSkillsRequest = { checkpoint: 'skills-1' };
    const name: BuiltInSkillName = checkpointed[0]!.name;
    const outcome: 'created' | 'updated' | 'unchanged' | 'skipped' = plain[0]!.outcome;
    const text: string = builtInSkills[name];
    // @ts-expect-error Only the SDK's skills are built in.
    const unknown: BuiltInSkillName = 'weekly-review';
    // @ts-expect-error The skill texts are immutable.
    builtInSkills['tidy-drive'] = '';
    // @ts-expect-error The install takes no target; it installs on main.
    await installBuiltInSkills(drive, { at: { kind: 'main' } });
    // @ts-expect-error The install overrides read-only files itself and takes no write options.
    await installBuiltInSkills(drive, {}, { overrideReadOnly: true });
    void unknown;
    void misnamed;
    return { outcome, text, fileId: plain[0]!.fileId, path: plain[0]!.path };
}
