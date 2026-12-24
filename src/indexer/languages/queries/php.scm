(class_declaration name: (name) @class.name) @class.def
(interface_declaration name: (name) @interface.name) @interface.def
(enum_declaration name: (name) @class.name) @class.def
(trait_declaration name: (name) @interface.name) @interface.def

(method_declaration name: (name) @method.name) @method.def
(function_definition name: (name) @function.name) @function.def

(base_clause [(name) (qualified_name)] @relation.inherits)
(class_interface_clause [(name) (qualified_name)] @relation.implements)
(use_declaration [(name) (qualified_name)] @relation.inherits)
(namespace_use_declaration) @import.use
[(require_expression) (require_once_expression) (include_expression) (include_once_expression)] @import.include

(function_call_expression (name) @call.name) @call.expr
(member_call_expression name: (name) @call.name) @call.expr
(nullsafe_member_call_expression name: (name) @call.name) @call.expr
(scoped_call_expression name: (name) @call.name) @call.expr
(object_creation_expression [(name) (qualified_name)] @new.name) @new.expr
