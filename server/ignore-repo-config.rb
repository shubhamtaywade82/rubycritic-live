# frozen_string_literal: true

# Loaded before RubyCritic runs on a project. RubyCritic reads ./.rubycritic.yml from the project,
# and 5.0.0 puts its `branch` value into a shell command, so the file is never read.
require 'rubycritic/cli/options/file'

options_file = RubyCritic::Cli::Options::File

# Refuse to run rather than read the project's config through a method this guard does not know.
unless options_file.method_defined?(:parse)
  abort 'rubycritic-live: cannot ignore .rubycritic.yml with this RubyCritic version, so it was not run'
end

options_file.prepend(Module.new { def parse; end })
