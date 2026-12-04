import { describe, expect, it } from 'vitest'
import { holdLabelOf, holdMessage, MERGE_READ_FIELDS } from './pr-hold.js'

describe('holdLabelOf (obj 902197)', () => {
  it.each(['hold', 'HOLD', 'On hold', 'on-hold', 'do-not-merge', 'Do Not Merge', 'do_not_merge', 'DNM', 'wip', 'no-merge'])('%s holds', name => {
    expect(holdLabelOf([{ name: 'bug' }, { name }])).toBe(name)
  })
  it.each([[[]], [[{ name: 'bug' }, { name: 'holding-pattern' }]], [null], [undefined], ['hold']])('%j does not hold', labels => {
    expect(holdLabelOf(labels)).toBeNull()
  })
  it('accepts plain strings', () => {
    expect(holdLabelOf(['enhancement', 'hold'])).toBe('hold')
  })
  it('message names the label and that nothing merged; fields include labels', () => {
    expect(holdMessage(5, 'a/b', 'hold')).toMatch(/"hold" label.*Nothing was merged/)
    expect(MERGE_READ_FIELDS.split(',')).toContain('labels')
  })
})
