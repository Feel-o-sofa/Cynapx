(class_declaration (identifier) @class.name) @class.def
(interface_declaration (identifier) @interface.name) @interface.def
(struct_declaration (identifier) @class.name) @class.def
(enum_declaration (identifier) @class.name) @class.def
(record_declaration (identifier) @class.name) @class.def
(method_declaration name: (identifier) @function.name parameters: (parameter_list) @function.params) @function.def
(constructor_declaration name: (identifier) @function.name parameters: (parameter_list) @function.params) @function.def

(base_list [(identifier) (qualified_name) (predefined_type) (generic_name)] @relation.inherits)

(invocation_expression function: [
    (identifier)
    (generic_name)
    (member_access_expression name: [(identifier) (generic_name)])
] @call.name) @call.expr
(using_directive [(identifier) (qualified_name)] @import.name)
(object_creation_expression type: (_) @new.name) @new.expr
(implicit_object_creation_expression) @new.expr
(constructor_initializer) @new.expr
