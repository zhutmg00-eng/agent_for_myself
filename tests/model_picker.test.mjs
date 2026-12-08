import assert from "node:assert/strict";
import { test } from "node:test";
import { groupModels } from "../web/js/models.js";
import { filterModelGroups, modelPickerMarkup } from "../web/js/model_picker.js";

test("model search retains distinct gateway routes even when display names coincide", () => {
  const groups = groupModels([
    { id: "auto/deepseek-v4.1-flash", display_name: "DeepSeek Flash" },
    { id: "workbuddy/deepseek-v4.1-flash", display_name: "DeepSeek Flash" },
    { id: "workbuddy-ai/deepseek-v4.1-flash", display_name: "DeepSeek Flash" },
  ]);
  assert.equal(filterModelGroups(groups, "deepseek flash")[0].items.length, 3);
  assert.deepEqual(filterModelGroups(groups, " WORKBUDDY/deepseek-v4.1-flash ").flatMap((g) => g.items.map((m) => m.id)),
    ["workbuddy/deepseek-v4.1-flash"]);
  assert.deepEqual(filterModelGroups(groups, "nonexistent"), []);
});

test("shared picker search and trigger reference instance-local accessible IDs", () => {
  for (const id of ["c-model", "composer-model", "task-model"]) {
    const markup = modelPickerMarkup(id);
    assert.ok(markup.includes(`aria-controls="${id}-panel"`));
    assert.ok(markup.includes(`aria-controls="${id}-list"`));
    assert.ok(markup.includes('role="combobox"'));
    assert.ok(markup.includes('role="listbox"'));
    assert.ok(!markup.includes("<select"));
  }
});
