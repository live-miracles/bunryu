import type { InputSettings } from "../types.ts";

// A pipeline that was never told otherwise: one SRT input.
const NEW_PIPELINE: InputSettings = {
  backup: false,
  autoSwitch: false,
  mainType: "srt",
  backupType: "srt",
};

// The settings asked for, over the current ones: what is left out stays. The backup input
// starts with the main input's type when backup is turned on, unless another is asked for;
// with backup off its type is the main one's and there is no automatic switch.
export function inputSettingsOver(
  asked: Partial<InputSettings>,
  current: InputSettings = NEW_PIPELINE,
): InputSettings {
  const backup = asked.backup ?? current.backup;
  const mainType = asked.mainType ?? current.mainType;
  const backupType =
    asked.backupType ?? (current.backup ? current.backupType : mainType);
  return {
    backup,
    autoSwitch: backup && (asked.autoSwitch ?? current.autoSwitch),
    mainType,
    backupType: backup ? backupType : mainType,
  };
}
