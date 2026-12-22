import { describe, expect, it } from 'vitest'
import { createArtifactTools } from './tools.js'

describe('artifact tool configuration metadata', () => {
  it('exposes Delivery Engine fields through the tool definition catalog', () => {
    const exportTool = createArtifactTools({
      getService: (() => undefined) as never,
    }).find((tool) => tool.definition.name === 'artifact.export')

    expect(exportTool?.definition.configFields?.map((field) => field.key)).toEqual([
      'deliveryEngineUrl',
      'deliveryApiKey',
      'deliveryMode',
    ])
  })
})
