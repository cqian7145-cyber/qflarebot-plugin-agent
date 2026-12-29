/**
 * Control Plane Operation Registry.
 *
 * Central registry holding all unified administrative operations shared across
 * Owner natural-language tools, Dashboard HTTP routes, and `/admin` commands.
 */
import type { ControlEntrypoint, ControlOperation } from './contracts.js'

export class OperationRegistry {
  private readonly operations = new Map<string, ControlOperation<any, any>>()

  register<TInput, TOutput>(operation: ControlOperation<TInput, TOutput>): this {
    this.operations.set(operation.meta.name, operation)
    return this
  }

  get(name: string): ControlOperation<any, any> | undefined {
    return this.operations.get(name)
  }

  has(name: string): boolean {
    return this.operations.has(name)
  }

  list(entrypoint?: ControlEntrypoint): ControlOperation<any, any>[] {
    const all = [...this.operations.values()].sort((a, b) =>
      a.meta.name.localeCompare(b.meta.name),
    )
    if (!entrypoint) return all
    return all.filter((op) => {
      if (entrypoint === 'owner_tool') return op.meta.allowOwnerTool
      if (entrypoint === 'dashboard') return op.meta.allowDashboard
      if (entrypoint === 'admin_command') return op.meta.allowAdminCommand
      return true
    })
  }
}
