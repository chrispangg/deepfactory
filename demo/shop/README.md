# storefront-demo

A small shop with its own software factory. It has no dependencies, and `node --test` runs every test.

- `src/` and `test/` are the shop: a cart, discount codes and a total.
- `factory/` says how agents work on this repo, in the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) format. Changing it is a pull request like any other.

## The factory

| Stage | Who | What happens |
| --- | --- | --- |
| Plan | builder | Reads the code and writes a short plan. Changes to prices, payments or orders wait for a person |
| Build | builder | Makes the change, with a test |
| Check | reviewer | Reads the diff and runs the tests. Sends it back if something is wrong |
| Handoff | foreman | Says what changed |

## Try it

There is one bug left in on purpose: the same discount code can be used twice on one cart. Ask for "Stop a discount code being used twice".
