import type { BoardStarterLocale, BoardTemplateId } from "@janosik/shared";
import type { TemplateCreateOutcome } from "@/components/board/TemplatePickerDialog";
import type { AddBoardOptions, useBoard } from "@/store/BoardContext";

/** Both pickers distinguish an unknown template from a denied write. */
export function templateActions(
  addBoard: ReturnType<typeof useBoard>["addBoard"],
  busy = false,
) {
  const create = async (
    name: string,
    options?: AddBoardOptions,
  ): Promise<TemplateCreateOutcome> => {
    if (busy) return null;
    let refusal: TemplateCreateOutcome = null;
    const id = await addBoard(
      name,
      options,
      () => {
        refusal = { code: "template_unavailable" };
      },
      (quota) => {
        refusal = { code: "quota", quota };
      },
    );
    return id ?? refusal;
  };
  return {
    createBoard: (
      name: string,
      template: BoardTemplateId,
      templateLocale: BoardStarterLocale,
      templateDate: string,
      templateUtcOffsetMinutes: number,
    ) =>
      create(name, {
        template,
        templateLocale,
        templateDate,
        templateUtcOffsetMinutes,
      }),
    createEmptyBoard: (name: string) => create(name),
  };
}
