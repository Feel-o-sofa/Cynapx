(class_declaration 
    [(type_identifier) (simple_identifier)] @class.name
) @class.def
(class_declaration
    (delegation_specifier [(user_type) (constructor_invocation)] @relation.inherits)
)
(object_declaration (type_identifier) @class.name) @class.def
(object_declaration
    (delegation_specifier [(user_type) (constructor_invocation)] @relation.inherits)
)
(function_declaration 
    (simple_identifier) @function.name
    (function_value_parameters) @function.params
) @function.def
(call_expression 
    [(navigation_expression (navigation_suffix (simple_identifier) @call.name)) (simple_identifier) @call.name]
) @call.expr
(import_header (identifier) @import.name)
