import { expect, test } from "bun:test"
import { projectConfigOptions } from "../src/protocol/config-projection"

test("projects canonical IDs into neutral option IDs without flattening groups or stringifying booleans", () => {
  expect(projectConfigOptions([
    {
      configId: "review-mode",
      type: "select",
      name: "Review mode",
      category: "mode",
      currentValue: "review",
      options: [{ value: "review", name: "Review", description: "Read only" }],
    },
    {
      configId: "model",
      type: "select",
      name: "Model",
      currentValue: "wide",
      options: [{ groupId: "large", name: "Large", options: [{ value: "wide", name: "Wide" }] }],
    },
    { configId: "sandbox", name: "Sandbox", type: "boolean", currentValue: false },
  ])).toEqual([
    {
      id: "review-mode",
      type: "select",
      name: "Review mode",
      category: "mode",
      currentValue: "review",
      options: [{ value: "review", name: "Review", description: "Read only" }],
    },
    {
      id: "model",
      type: "select",
      name: "Model",
      currentValue: "wide",
      options: [{ group: "large", name: "Large", options: [{ value: "wide", name: "Wide" }] }],
    },
    { id: "sandbox", name: "Sandbox", type: "boolean", currentValue: false },
  ])
})
